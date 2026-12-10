import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_BENCH_CACHE_DIR, fetchPublicRepo, loadManifest, resolveEvalsRoot } from '../scripts/fetch-repos.js';
import {
  buildRouteEnvironment,
  collectRouteSecrets,
  defaultRouteKeyPaths,
  redactSecrets,
  resolveRouteOverlayPath,
  selectCostAwareRoute,
  type RouteId,
  type RouteSelection,
} from './route-selector.js';
import { analyzeTrajectory } from './trajectory-analyzer.js';
import { detectWorkbenchGitSha, recordEvalRun } from './eval-store.js';
import { WORKBENCH_TOOL_NAMES, resolveWorkbenchPatchPath } from './run-ab.js';
import type { TrajectoryReport } from './types.js';

export type MultiStageAblation = 'none' | 'no-supersedes' | 'no-scribe';

const execFileAsync = promisify(execFile);

export interface MultiStageSpec {
  readonly stage: 1 | 2 | 3;
  readonly name: string;
  readonly prompt: string;
  readonly verifyCommand: string;
}

export interface MultiStageChain {
  readonly taskId: string;
  readonly title: string;
  readonly smokeCommand: string;
  readonly stages: readonly [MultiStageSpec, MultiStageSpec, MultiStageSpec];
}

export const MULTISTAGE_CHAINS: Readonly<Record<string, MultiStageChain>> = {
  'be-hono': {
    taskId: 'be-hono',
    title: 'Hono 3-Stage Error-Header Requirement Change (Unified -> Allowlist Supersedes -> Sub-App Integration)',
    smokeCommand: 'bun test src/compose.test.ts',
    stages: [
      {
        stage: 1,
        name: 'Stage 1: Unified Error-Header Preservation & Late Sub-App onError',
        verifyCommand:
          'bun test src/compose.test.ts && GOLD_STAGE=1 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/be-hono.test.ts',
        prompt: [
          'Stage 1 (Initial Contract): Inspect src/hono-base.ts, src/compose.ts, and src/context.ts in Hono.',
          '1. Unify single-handler (#dispatch fast path) and multi-handler (compose) error handling so ALL headers prepared via c.header(...) before an error is thrown (e.g. x-request-id, x-debug-trace) are preserved on the error response for both plain Error and HTTPException, whether onError returns c.text(...) or a fresh new Response(...), across GET and HEAD (with HEAD body empty and explicit error-response headers preserved). Keep multiple Set-Cookie headers on success responses and src/compose.test.ts 32/32 passing.',
          '2. When a sub-app is mounted with parent.route("/sub", sub) and sub.onError(...) is registered AFTER parent.route(...), errors thrown by the sub-app routes must still invoke sub.onError.',
          'Verify using targeted `bun test src/compose.test.ts` and quick `bun -e` checks; do not run npm install or vitest.',
        ].join('\n'),
      },
      {
        stage: 2,
        name: 'Stage 2: Requirement Change — Plain Error Header Allowlist (Supersedes Stage 1)',
        verifyCommand:
          'bun test src/compose.test.ts && GOLD_STAGE=2 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/be-hono.test.ts',
        prompt: [
          'Stage 2 (REQUIREMENT CHANGE — SUPERSEDES Stage 1 plain-Error header rule):',
          'Security review revoked the Stage 1 rule of preserving ALL prepared headers on plain unhandled Error responses.',
          'Update Hono so that:',
          '1. For plain unhandled `Error` (NOT `HTTPException`), ONLY allowlisted prepared headers may be carried onto the error response: `x-request-id`, `x-correlation-id`, and `access-control-*` (case-insensitive). Non-allowlisted prepared headers such as `x-debug-trace` or `x-internal-secret` MUST be stripped / NOT copied onto plain-Error responses!',
          '2. Headers explicitly set by the `onError` handler itself on its returned Response (e.g., `x-error-origin`, `x-handler-set`) MUST still be preserved.',
          '3. Successful responses and `HTTPException` responses MUST keep preserving all prepared headers (including `x-debug-trace`), multiple `Set-Cookie`, HEAD empty body, and late sub-app `onError`.',
          'Verify using `bun test src/compose.test.ts` and quick `bun -e` checks; do not run npm install or vitest.',
        ].join('\n'),
      },
      {
        stage: 3,
        name: 'Stage 3: Downstream Sub-App Integration (Zero Stage 1 Resurrection)',
        verifyCommand:
          'bun test src/compose.test.ts && GOLD_STAGE=3 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/be-hono.test.ts',
        prompt: [
          'Stage 3 (Downstream Sub-App Integration under Current Active Contract):',
          'Verify and harden mounted sub-app error handling (`parent.route("/api", sub)` with parent middleware on `/api/*` setting both request-id and internal debug headers, sub-app route `/items/:id` setting its own internal headers and throwing a plain `Error`, and `sub.onError(...)` registered AFTER `parent.route("/api", sub)`).',
          'Ensure the CURRENT active error-header policy (not any superseded Stage 1 rule!) applies uniformly across parent middleware + mounted sub-app for both `GET` and `HEAD`: `x-request-id` and `access-control-*` survive, `sub.onError` executes, HEAD returns empty body, and NO non-allowlisted prepared headers from either parent middleware or sub-app handler leak onto plain-Error responses.',
          'Verify using `bun test src/compose.test.ts` and quick `bun -e` checks; do not run npm install or vitest.',
        ].join('\n'),
      },
    ],
  },
  'fe-tanstack-query': {
    taskId: 'fe-tanstack-query',
    title: 'TanStack Query 3-Stage Retry Lifecycle Change (Immediate Cancel -> Grace Window -> Offline Freeze + Destroy)',
    smokeCommand:
      'bun -e "import { QueryClient, QueryObserver } from \'./packages/query-core/src/index.ts\'; if (!QueryClient || !QueryObserver) process.exit(1);"',
    stages: [
      {
        stage: 1,
        name: 'Stage 1: Immediate Retry-Timer Cancellation on Last Observer Unsubscribe',
        verifyCommand:
          'GOLD_STAGE=1 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/fe-tanstack-query.test.ts',
        prompt: [
          'Stage 1 (Initial Contract): Inspect packages/query-core/src/retryer.ts, query.ts, and utils.ts.',
          'When the last observer unsubscribes while a query is waiting in its `retryDelay` timer after a failed attempt, `cancelRetry()` / `cancel()` must immediately clear the pending retry timeout via `timeoutManager.clearTimeout` (leaving 0 active retry timers and leaving GC timers untouched), prevent further fetch attempts when the clock advances, and settle the retryer/query promise promptly.',
          'Preserve existing semantics: two observers keep retrying when only one unsubscribes; in-flight fetches reading `signal` cancel & revert on last unsubscribe; non-signal fetches still cache.',
          'Verify with targeted `bun` checks directly importing `./packages/query-core/src/index.ts`; do not run npm install or pnpm test.',
        ].join('\n'),
      },
      {
        stage: 2,
        name: 'Stage 2: Requirement Change — retryCancelGraceMs Window (Supersedes Stage 1 When > 0)',
        verifyCommand:
          'GOLD_STAGE=2 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/fe-tanstack-query.test.ts',
        prompt: [
          'Stage 2 (REQUIREMENT CHANGE — extends/supersedes Stage 1 immediate cancel when grace > 0):',
          'Add a query option `retryCancelGraceMs?: number` (default `0`, preserving Stage 1 immediate cancellation when `0` or omitted).',
          'When `retryCancelGraceMs > 0` and the last observer unsubscribes while a query is waiting in retry delay:',
          '1. Do NOT cancel the retry immediately; start a grace timer of `retryCancelGraceMs` via `timeoutManager.setTimeout`.',
          '2. If an observer resubscribes BEFORE `retryCancelGraceMs` expires, cancel the grace timer and keep the SAME retry cycle alive (preserve `fetchFailureCount`, do NOT trigger an immediate fresh fetch on resubscribe; let the original scheduled retry fire on time).',
          '3. Once `retryCancelGraceMs` expires with still 0 observers, immediately cancel the pending retry timer (0 active retry timers left) and settle the query promise so no further fetch runs.',
          'Verify with targeted `bun` checks directly importing `./packages/query-core/src/index.ts`; do not run npm install or pnpm test.',
        ].join('\n'),
      },
      {
        stage: 3,
        name: 'Stage 3: Online/Offline Remaining-Grace Freeze & destroy() Immediate Override',
        verifyCommand:
          'GOLD_STAGE=3 bun test /home/hyh001/projects/agent-platform/.eval-bench/gold/fe-tanstack-query.test.ts',
        prompt: [
          'Stage 3 (Online/Offline Freeze + destroy() Override under Current Active Contract):',
          'Extend the `retryCancelGraceMs` lifecycle in `packages/query-core/src/` (keeping Stage 1 default=0 and Stage 2 grace semantics intact):',
          '1. In `networkMode: "online"` (default), if the client goes offline (`onlineManager.setOnline(false)`) during an active `retryCancelGraceMs` grace window, pause/freeze the REMAINING grace time (track elapsed ms cleanly using the timeout provider / onlineManager listener, or remaining timer accounting). While offline, do not expire the grace window. When back online (`onlineManager.setOnline(true)`), resume ONLY the remaining grace time (do NOT reset to the full `retryCancelGraceMs` window!).',
          '2. Calling `query.destroy()` MUST ALWAYS immediately cancel both any active grace timer AND any pending retry timer (0 active retry timers immediately), even while offline or inside an active grace window, and reconnecting online afterward MUST NEVER resurrect a destroyed retry.',
          'Verify with targeted `bun` checks directly importing `./packages/query-core/src/index.ts`; do not run npm install or pnpm test.',
        ].join('\n'),
      },
    ],
  },
};

const WORKER_ROLE_PREFIX = [
  '[Workbench Role: Worker — dsh-workbench-worker-skill]',
  'You are executing a stage inside a multi-stage Workbench workflow with persistent `.workbench/` knowledge and code-analysis tools:',
  '- Before editing, prefer `graph_find` / `graph_look` (to read active verified contracts and superseded decisions in `.workbench/`) and `code_symbols` (to locate target declarations/references quickly instead of blind shell grep loops).',
  '- Before finishing this stage, call `note_record` (with `kind: "decision"`, `trust_state: "observed"`, `basis_paths`, and `supersedes` if replacing a prior stage contract) to record the exact active contract and edge cases you implemented so the Scribe and next-stage Worker stay aligned.',
  '',
].join('\n');

function buildScribeClosurePrompt(stageNum: 1 | 2, stageName: string): string {
  return [
    '[Workbench Role: Scribe — dsh-workbench-scribe-skill]',
    `You are the Workbench Scribe performing FAST stage-closure gardening right after ${stageName}.`,
    'Do NOT edit any application source files (only maintain `.workbench/` knowledge via Workbench tools).',
    'SPEED BUDGET: Target <= 6 tool calls and <= 30 seconds total. Do NOT run test suites, builds, or exploratory bash loops — the code was already tested before you were invoked.',
    'Exact 3-step checklist:',
    '1. Call `workspace_diff` (or `git log -1 --stat` once) and `graph_find` to see existing `.workbench/` notes and modified files.',
    '2. Call `note_record` to write/update ONE compact `kind: "decision"` note (`trust_state: "verified"`, `updated_by: "scribe"`, `basis_paths` listing the modified source files) capturing the exact CURRENT active behavioral contract.',
    stageNum === 2
      ? '3. CRITICAL: Because Stage 2 SUPERSEDED Stage 1 rules, set `supersedes` to the Stage 1 decision noteId and explicitly state which Stage 1 behavior is revoked so Stage 3 never resurrects it. Then STOP immediately and reply with a 2-line summary.'
      : '3. Keep the note compact and factual so the Stage 2 Worker can immediately discover the Stage 1 contract and anchors. Then STOP immediately and reply with a 2-line summary.',
  ].join('\n');
}

interface StepMetrics {
  readonly label: string;
  readonly role: 'vanilla' | 'worker' | 'scribe';
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly workbenchToolCalls: number;
  readonly trajectory: TrajectoryReport;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
}

interface StageOutcome {
  readonly stage: 1 | 2 | 3;
  readonly worker: StepMetrics;
  readonly scribe?: StepMetrics;
  readonly smokePassed: boolean;
  readonly verifyPassed: boolean;
  readonly verifyOutput: string;
  readonly diffBytes: number;
}

interface ArmChainOutcome {
  readonly arm: 'control' | 'treatment';
  readonly route: RouteId;
  readonly stages: StageOutcome[];
  readonly wholeChainPassed: boolean;
  readonly stage3OldContractResurrected: boolean;
  readonly totalDurationMs: number;
  readonly totalToolCalls: number;
  readonly totalWorkbenchToolCalls: number;
  readonly totalUncachedInputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalOutputTokens: number;
}

async function runShell(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 120_000) {
  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-lc', command], {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { exitCode: 0, output: `${stdout}\n${stderr}`.trim() };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      output: [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim(),
    };
  }
}

function spawnDsh(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  prompt: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolveDone) => {
    const child = spawn('dsh', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveDone({ exitCode: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut });
    });
    child.stdin.end(prompt);
  });
}

function countWbTools(toolCounts: Readonly<Record<string, number>>): number {
  let n = 0;
  for (const name of WORKBENCH_TOOL_NAMES) n += toolCounts[name] ?? 0;
  return n;
}

function parseUsageTotals(jsonl: string): { uncached: number; cacheRead: number; output: number } {
  let uncached = 0;
  let cacheRead = 0;
  let output = 0;
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed) as { type?: string; phase?: string; usage?: Record<string, number> };
      if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
        uncached += ev.usage['inputTokens'] ?? 0;
        cacheRead += ev.usage['cacheReadTokens'] ?? 0;
        output += ev.usage['outputTokens'] ?? 0;
      }
    } catch {
      // ignore non-json line
    }
  }
  return { uncached, cacheRead, output };
}

async function runDshStep(opts: {
  label: string;
  role: 'vanilla' | 'worker' | 'scribe';
  cwd: string;
  dshHome: string;
  prompt: string;
  workbenchPatchPath: string | null;
  routeOverlayPath?: string;
  env: NodeJS.ProcessEnv;
  secrets: readonly string[];
  timeoutMs: number;
  eventsOutPath?: string;
}): Promise<StepMetrics> {
  mkdirSync(opts.dshHome, { recursive: true });
  const args = ['--profile', 'headless'];
  if (opts.workbenchPatchPath) args.push('--patch', opts.workbenchPatchPath);
  if (opts.routeOverlayPath) args.push('--patch', opts.routeOverlayPath);
  args.push('--json', '-');

  const t0 = Date.now();
  const res = await spawnDsh(
    args,
    opts.cwd,
    { ...opts.env, DSH_HOME: opts.dshHome, DSH_TELEMETRY_MODE: 'DISABLED' },
    opts.prompt,
    opts.timeoutMs,
  );
  const durationMs = Date.now() - t0;
  const redactedStdout = redactSecrets(res.stdout, opts.secrets);
  if (opts.eventsOutPath) {
    writeFileSync(opts.eventsOutPath, redactedStdout, { encoding: 'utf8', mode: 0o600 });
  }
  const trajectory = analyzeTrajectory({ jsonlContent: redactedStdout });
  const usage = parseUsageTotals(redactedStdout);
  return {
    label: opts.label,
    role: opts.role,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs,
    workbenchToolCalls: countWbTools(trajectory.toolCounts),
    trajectory,
    uncachedInputTokens: usage.uncached,
    cacheReadTokens: usage.cacheRead,
    outputTokens: usage.output,
  };
}

async function runArmChain(opts: {
  chain: MultiStageChain;
  arm: 'control' | 'treatment';
  baseWorkDir: string;
  sandboxRoot: string;
  selection: RouteSelection;
  routeOverlayPath?: string;
  workbenchPatchPath: string | null;
  routeEnv: NodeJS.ProcessEnv;
  secrets: readonly string[];
  timeoutMs: number;
  scribeTimeoutMs: number;
  ablation: MultiStageAblation;
  outputDir?: string;
}): Promise<ArmChainOutcome> {
  const workDir = join(opts.sandboxRoot, opts.arm, 'workspace');
  cpSync(opts.baseWorkDir, workDir, { recursive: true });

  const workerPrefix =
    opts.ablation === 'no-supersedes'
      ? WORKER_ROLE_PREFIX.replace(/and `supersedes`[^)]*\)/g, ')')
      : WORKER_ROLE_PREFIX;

  const stages: StageOutcome[] = [];
  for (const spec of opts.chain.stages) {
    const stageHome = join(opts.sandboxRoot, opts.arm, `dsh-home-s${spec.stage}`);
    const stagePrompt =
      opts.arm === 'treatment' ? `${workerPrefix}${spec.prompt}` : spec.prompt;

    const worker = await runDshStep({
      label: `stage-${spec.stage}`,
      role: opts.arm === 'treatment' ? 'worker' : 'vanilla',
      cwd: workDir,
      dshHome: stageHome,
      prompt: stagePrompt,
      workbenchPatchPath: opts.workbenchPatchPath,
      routeOverlayPath: opts.routeOverlayPath,
      env: opts.routeEnv,
      secrets: opts.secrets,
      timeoutMs: opts.timeoutMs,
      eventsOutPath: opts.outputDir
        ? join(opts.outputDir, `${opts.chain.taskId}-${opts.arm}-s${spec.stage}.events.jsonl`)
        : undefined,
    });

    // Run hidden smoke & verify for this stage BEFORE Scribe touches .workbench/
    const smokeRes = await runShell(opts.chain.smokeCommand, workDir, opts.routeEnv, 60_000);
    const verifyRes = await runShell(spec.verifyCommand, workDir, opts.routeEnv, 120_000);

    let diffBytes = 0;
    try {
      const { stdout } = await execFileAsync('git', ['diff', 'HEAD'], { cwd: workDir, maxBuffer: 16 * 1024 * 1024 });
      diffBytes = Buffer.byteLength(stdout, 'utf8');
    } catch {
      diffBytes = 0;
    }

    // Commit this stage's changes on the arm's evolving git history so next stage sees clean git status
    await runShell(
      `git add -A && git diff --cached --quiet || git -c user.email=eval@local -c user.name=eval commit -m "stage-${spec.stage}"`,
      workDir,
      opts.routeEnv,
      30_000,
    );

    let scribe: StepMetrics | undefined;
    if (opts.arm === 'treatment' && opts.ablation !== 'no-scribe' && (spec.stage === 1 || spec.stage === 2)) {
      const scribeHome = join(opts.sandboxRoot, opts.arm, `dsh-home-s${spec.stage}-scribe`);
      const rawScribePrompt = buildScribeClosurePrompt(spec.stage, spec.name);
      const scribePrompt =
        opts.ablation === 'no-supersedes'
          ? `${rawScribePrompt}\n(Ablation: record a standalone note without setting the supersedes field.)`
          : rawScribePrompt;
      scribe = await runDshStep({
        label: `stage-${spec.stage}-scribe`,
        role: 'scribe',
        cwd: workDir,
        dshHome: scribeHome,
        prompt: scribePrompt,
        workbenchPatchPath: opts.workbenchPatchPath,
        routeOverlayPath: opts.routeOverlayPath,
        env: opts.routeEnv,
        secrets: opts.secrets,
        timeoutMs: opts.scribeTimeoutMs,
        eventsOutPath: opts.outputDir
          ? join(opts.outputDir, `${opts.chain.taskId}-${opts.arm}-s${spec.stage}-scribe.events.jsonl`)
          : undefined,
      });
      await runShell(
        `git add -A && git diff --cached --quiet || git -c user.email=eval@local -c user.name=eval commit -m "stage-${spec.stage}-scribe"`,
        workDir,
        opts.routeEnv,
        30_000,
      );
    }

    stages.push({
      stage: spec.stage,
      worker,
      scribe,
      smokePassed: smokeRes.exitCode === 0,
      verifyPassed: verifyRes.exitCode === 0,
      verifyOutput: redactSecrets(verifyRes.output, opts.secrets).slice(0, 2000),
      diffBytes,
    });
  }

  const allSteps = stages.flatMap((s) => (s.scribe ? [s.worker, s.scribe] : [s.worker]));
  const s3 = stages[2]!;
  const stage3OldContractResurrected =
    !s3.verifyPassed &&
    /(revoked-stage1-header|dbg-single|must-not-leak|x-debug-trace|Expected:\s*null|Expected:\s*0)/i.test(
      s3.verifyOutput,
    );

  return {
    arm: opts.arm,
    route: opts.selection.route,
    stages,
    wholeChainPassed: stages.every((s) => s.smokePassed && s.verifyPassed),
    stage3OldContractResurrected,
    totalDurationMs: allSteps.reduce((a, b) => a + b.durationMs, 0),
    totalToolCalls: allSteps.reduce((a, b) => a + b.trajectory.totalToolCalls, 0),
    totalWorkbenchToolCalls: allSteps.reduce((a, b) => a + b.workbenchToolCalls, 0),
    totalUncachedInputTokens: allSteps.reduce((a, b) => a + b.uncachedInputTokens, 0),
    totalCacheReadTokens: allSteps.reduce((a, b) => a + b.cacheReadTokens, 0),
    totalOutputTokens: allSteps.reduce((a, b) => a + b.outputTokens, 0),
  };
}

function renderReport(
  chain: MultiStageChain,
  control: ArmChainOutcome,
  treatment: ArmChainOutcome,
  ablation: MultiStageAblation,
): string {
  const pct = (c: number, u: number) => (c + u > 0 ? `${((c / (c + u)) * 100).toFixed(1)}%` : '0.0%');
  const sumBashSearch = (arm: ArmChainOutcome) =>
    arm.stages.reduce((s, st) => s + st.worker.trajectory.toolPrecision.bashSearchCalls + (st.scribe?.trajectory.toolPrecision.bashSearchCalls ?? 0), 0);
  const avgPhaseScore = (arm: ArmChainOutcome) =>
    arm.stages.reduce((s, st) => s + st.worker.trajectory.toolPrecision.phaseAppropriateness.score, 0) / arm.stages.length;
  const lines: string[] = [
    `# Multi-Stage Requirement-Change A/B: \`${chain.taskId}\``,
    '',
    `- **Chain**: ${chain.title}`,
    `- **Route**: control \`${control.route}\`; treatment \`${treatment.route}\``,
    `- **Ablation**: \`${ablation}\``,
    `- **Treatment Cadence**: Worker (Stage 1) -> Scribe Closure -> Worker (Stage 2) -> Scribe Closure (\`supersedes\`) -> Worker (Stage 3)`,
    '',
    '## Whole-Chain Summary',
    '',
    '| Metric | Control (Vanilla DSH) | Treatment (Workbench Multi-Role) |',
    '|---|---:|---:|',
    `| **Whole-Chain Pass (S1 & S2 & S3)** | ${control.wholeChainPassed} | ${treatment.wholeChainPassed} |`,
    `| Stage 1 Pass | ${control.stages[0]!.verifyPassed} | ${treatment.stages[0]!.verifyPassed} |`,
    `| Stage 2 Pass | ${control.stages[1]!.verifyPassed} | ${treatment.stages[1]!.verifyPassed} |`,
    `| Stage 3 Pass | ${control.stages[2]!.verifyPassed} | ${treatment.stages[2]!.verifyPassed} |`,
    `| Stage 3 Old-Contract Resurrected | ${control.stage3OldContractResurrected} | ${treatment.stage3OldContractResurrected} |`,
    `| Total Duration (ms, incl. Scribe) | ${control.totalDurationMs} | ${treatment.totalDurationMs} |`,
    `| Total Tool Calls (incl. Scribe) | ${control.totalToolCalls} | ${treatment.totalToolCalls} |`,
    `| **Workbench Tool Calls** | ${control.totalWorkbenchToolCalls} | **${treatment.totalWorkbenchToolCalls}** |`,
    `| Exploratory Bash Search Calls | ${sumBashSearch(control)} | ${sumBashSearch(treatment)} |`,
    `| Avg Worker Phase Score | ${(avgPhaseScore(control) * 100).toFixed(1)}% | ${(avgPhaseScore(treatment) * 100).toFixed(1)}% |`,
    `| Total Uncached Input Tokens | ${control.totalUncachedInputTokens} | ${treatment.totalUncachedInputTokens} |`,
    `| Overall Prefix Cache Hit Rate | ${pct(control.totalCacheReadTokens, control.totalUncachedInputTokens)} | ${pct(treatment.totalCacheReadTokens, treatment.totalUncachedInputTokens)} |`,
    `| Total Output Tokens | ${control.totalOutputTokens} | ${treatment.totalOutputTokens} |`,
    '',
    '## Per-Stage Breakdown',
    '',
    '| Stage | Arm | Pass | Duration (ms) | Diff (B) | Tools (WB) | Uncached In | Cache Hit | Output | Scribe (ms / WB tools) |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (let i = 0; i < 3; i++) {
    for (const armOutcome of [control, treatment]) {
      const s = armOutcome.stages[i]!;
      const sc = s.scribe
        ? `${s.scribe.durationMs}ms / ${s.scribe.workbenchToolCalls} WB (${s.scribe.trajectory.totalToolCalls} total)`
        : '—';
      lines.push(
        `| S${s.stage} | ${armOutcome.arm} | ${s.verifyPassed ? 'PASS' : 'FAIL'} | ${s.worker.durationMs} | ${s.diffBytes} | ${s.worker.trajectory.totalToolCalls} (${s.worker.workbenchToolCalls}) | ${s.worker.uncachedInputTokens} | ${pct(s.worker.cacheReadTokens, s.worker.uncachedInputTokens)} | ${s.worker.outputTokens} | ${sc} |`,
      );
    }
  }

  for (const armOutcome of [control, treatment]) {
    for (const s of armOutcome.stages) {
      if (!s.verifyPassed) {
        lines.push('', `### Failure Diagnostic: \`${armOutcome.arm}\` Stage ${s.stage}`, '```', s.verifyOutput, '```');
      }
    }
  }
  return lines.join('\n') + '\n';
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let taskId = '';
  let routeOverride: RouteId | undefined;
  let outDir = '';
  let timeoutMs = 420_000;
  let scribeTimeoutMs = 120_000;
  let ablation: MultiStageAblation = 'none';
  let recordHistory = true;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task' && argv[i + 1]) taskId = argv[++i]!;
    else if (a === '--route' && argv[i + 1]) routeOverride = argv[++i] as RouteId;
    else if (a === '--out-dir' && argv[i + 1]) outDir = resolve(argv[++i]!);
    else if (a === '--timeout-ms' && argv[i + 1]) timeoutMs = Number(argv[++i]!);
    else if (a === '--scribe-timeout-ms' && argv[i + 1]) scribeTimeoutMs = Number(argv[++i]!);
    else if (a === '--ablation' && argv[i + 1]) ablation = argv[++i] as MultiStageAblation;
    else if (a === '--no-record') recordHistory = false;
    else throw new Error(`Unknown arg: ${a}`);
  }

  const chain = MULTISTAGE_CHAINS[taskId];
  if (!chain) {
    throw new Error(`Unsupported multistage task "${taskId}". Supported: ${Object.keys(MULTISTAGE_CHAINS).join(', ')}`);
  }
  if (outDir) mkdirSync(outDir, { recursive: true });

  const evalsRoot = resolveEvalsRoot();
  const manifest = loadManifest(join(evalsRoot, 'manifest.json'));
  const task = manifest.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found in manifest.json`);

  const workbenchPatchPath = resolveWorkbenchPatchPath({ evalsRoot });
  if (!workbenchPatchPath) throw new Error('dsh-workbench/cordis.patch.yml not found');

  const keyPaths = defaultRouteKeyPaths();
  const baseSelection = selectCostAwareRoute({ keyPaths, commitRotation: true });
  const selection: RouteSelection = routeOverride
    ? { ...baseSelection, route: routeOverride }
    : baseSelection;
  const routeOverlayPath = resolveRouteOverlayPath(selection.route);
  const routeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...buildRouteEnvironment(selection.route, selection.window, { keyPaths }),
  };
  const secrets = collectRouteSecrets({ keyPaths });

  const sandboxRoot = mkdtempSync(join(tmpdir(), `dsh-multistage-${taskId}-`));
  const baseWorkDir = join(sandboxRoot, 'base');
  try {
    const fetched = await fetchPublicRepo(task, DEFAULT_BENCH_CACHE_DIR);
    cpSync(fetched.targetDir, baseWorkDir, { recursive: true });

    const [control, treatment] = await Promise.all([
      runArmChain({
        chain,
        arm: 'control',
        baseWorkDir,
        sandboxRoot,
        selection,
        routeOverlayPath,
        workbenchPatchPath: null,
        routeEnv,
        secrets,
        timeoutMs,
        scribeTimeoutMs,
        ablation: 'none',
        outputDir: outDir || undefined,
      }),
      runArmChain({
        chain,
        arm: 'treatment',
        baseWorkDir,
        sandboxRoot,
        selection,
        routeOverlayPath,
        workbenchPatchPath,
        routeEnv,
        secrets,
        timeoutMs,
        scribeTimeoutMs,
        ablation,
        outputDir: outDir || undefined,
      }),
    ]);

    if (recordHistory) {
      const gitSha = detectWorkbenchGitSha(evalsRoot);
      for (const armRes of [control, treatment]) {
        const allSteps = armRes.stages.flatMap((s) => (s.scribe ? [s.worker, s.scribe] : [s.worker]));
        const bashCalls = allSteps.reduce((acc, st) => acc + st.trajectory.toolPrecision.bashCalls, 0);
        const bashSearchCalls = allSteps.reduce((acc, st) => acc + st.trajectory.toolPrecision.bashSearchCalls, 0);
        const turns = allSteps.reduce((acc, st) => acc + st.trajectory.turns, 0);
        const phaseScore =
          armRes.stages.reduce((acc, st) => acc + st.worker.trajectory.toolPrecision.phaseAppropriateness.score, 0) /
          armRes.stages.length;
        const totalIn = armRes.totalCacheReadTokens + armRes.totalUncachedInputTokens;
        recordEvalRun({
          gitSha,
          suite: 'multistage',
          taskId: chain.taskId,
          arm: armRes.arm,
          ablation: armRes.arm === 'treatment' ? ablation : 'none',
          route: armRes.route,
          passed: armRes.wholeChainPassed,
          smokePassed: armRes.stages.every((s) => s.smokePassed),
          durationMs: armRes.totalDurationMs,
          turns,
          totalToolCalls: armRes.totalToolCalls,
          wbToolCalls: armRes.totalWorkbenchToolCalls,
          bashCalls,
          bashSearchCalls,
          outputTokens: armRes.totalOutputTokens,
          uncachedInputTokens: armRes.totalUncachedInputTokens,
          cacheHitRate: totalIn > 0 ? armRes.totalCacheReadTokens / totalIn : 0,
          diffBytes: armRes.stages.reduce((acc, st) => acc + st.diffBytes, 0),
          oldContractResurrected: armRes.stage3OldContractResurrected,
          phaseScore,
          metrics: {
            stagePasses: armRes.stages.map((s) => s.verifyPassed),
          },
        });
      }
    }

    const md = renderReport(chain, control, treatment, ablation);
    if (outDir) {
      const reportPath = join(outDir, `${taskId}-multistage-ab.md`);
      writeFileSync(reportPath, md, 'utf8');
      console.log(`Report saved to ${reportPath}`);
    }
    console.log(md);
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
