import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_BENCH_CACHE_DIR, fetchPublicRepo, loadManifest, resolveEvalsRoot } from '../scripts/fetch-repos.js';
import { DEFAULT_CODEX_BIN, judgeDiffWithCodex, type JudgeDiffResult } from './codex-bridge.js';
import {
  buildRouteEnvironment,
  collectRouteSecrets,
  defaultRouteKeyPaths,
  executeWithRouteFallback,
  redactSecrets,
  resolveRouteOverlayPath,
  selectCostAwareRoute,
  type RouteId,
  type RouteKeyPaths,
  type RouteSelection,
  type Utc8Window,
} from './route-selector.js';
import { analyzeTrajectory, renderTrajectoryMarkdown } from './trajectory-analyzer.js';
import {
  computePassAtK,
  computePassPowK,
  detectWorkbenchGitSha,
  recordEvalRun,
} from './eval-store.js';
import type { BenchmarkTask, TrajectoryReport } from './types.js';

const execFileAsync = promisify(execFile);

export type AbArm = 'control' | 'treatment';
export type AbRunnerKind = 'dsh' | 'codex';

export const WORKBENCH_TOOL_NAMES = [
  'code_symbols',
  'workspace_diff',
  'graph_look',
  'graph_find',
  'note_record',
  'graph_lint',
  'graph_maintain',
  'epic_plan',
] as const;

/** Route metadata shared with reports; never carries key material or key paths. */
export interface RouteMetadata {
  route: RouteId;
  window: Utc8Window;
  hour: number;
}

export interface ArmOutcome {
  arm: AbArm;
  workDir: string;
  dshHome: string;
  runner: AbRunnerKind;
  exitCode: number;
  durationMs: number;
  smokePassed: boolean;
  verifyPassed: boolean;
  verifyOutput: string;
  diffBytes: number;
  workbenchPatchPath: string | null;
  workbenchToolCalls: number;
  trajectory: TrajectoryReport;
  route?: RouteMetadata;
  judge?: JudgeDiffResult;
}

export interface PairedAbReport {
  taskId: string;
  runner: AbRunnerKind;
  route?: RouteMetadata;
  control: ArmOutcome;
  treatment: ArmOutcome;
  markdown: string;
  reportPath?: string;
}

export interface RunPairedAbOptions {
  taskId: string;
  runner?: AbRunnerKind;
  model?: string;
  patchPath?: string;
  allowCodexBaseline?: boolean;
  withJudge?: boolean;
  judgeModel?: string;
  cacheDir?: string;
  outputDir?: string;
  timeoutMs?: number;
  /** Number of independent paired trials to run (default 1; enables pass@1 and pass^k reporting). */
  trials?: number;
  /** Whether to persist real (non-mock) runs into results/eval-history.sqlite (default true). */
  recordHistory?: boolean;
  /** Test/integration injection point; production uses the real spawned CLI. */
  spawnCli?: CliSpawn;
  keepWorkdirs?: boolean;
  autoRoute?: boolean;
  /** Optional explicit provider route override (e.g. deepseek, ollama, opencode-1, opencode-2). */
  routeOverride?: RouteId;
  routeNow?: Date;
  routeKeyPaths?: Partial<RouteKeyPaths>;
  routeStateFile?: string;
  routeFailedRoutes?: ReadonlySet<string>;
  routeOverlayPaths?: Partial<Record<RouteId, string>>;
}

export interface BuildArmInvocationOptions {
  armDir?: string;
  model?: string;
  patchPath?: string;
  allowCodexBaseline?: boolean;
  evalsRoot?: string;
  autoRoute?: boolean;
  /** Optional explicit provider route override (e.g. deepseek, ollama, opencode-1, opencode-2). */
  routeOverride?: RouteId;
  routeNow?: Date;
  routeKeyPaths?: Partial<RouteKeyPaths>;
  routeStateFile?: string;
  routeFailedRoutes?: ReadonlySet<string>;
  routeSelection?: RouteSelection;
  routeOverlayPaths?: Partial<Record<RouteId, string>>;
}

export interface ArmInvocation {
  runner: AbRunnerKind;
  prompt: string;
  args: string[];
  workbenchPatchPath: string | null;
  route?: RouteMetadata;
}

/**
 * Counts invocations across the 8 DSH Workbench tools from `trajectory.toolCounts`.
 */
export function countWorkbenchToolCalls(toolCounts?: Record<string, number>): number {
  if (!toolCounts) return 0;
  let total = 0;
  for (const name of WORKBENCH_TOOL_NAMES) {
    const count = toolCounts[name];
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      total += count;
    }
  }
  return total;
}

/**
 * Resolves the `cordis.patch.yml` path for DSH Workbench treatment runs.
 * Explicit `patchPath` is validated without fallback; otherwise probes `../dsh-workbench/cordis.patch.yml`
 * and `../cordis.patch.yml` relative to `evalsRoot`.
 */
export function resolveWorkbenchPatchPath(opts?: { patchPath?: string; evalsRoot?: string }): string | null {
  const explicitPatch = opts?.patchPath?.trim();
  if (explicitPatch) {
    const resolved = resolve(explicitPatch);
    return existsSync(resolved) ? resolved : null;
  }

  const evalsRoot = opts?.evalsRoot ? resolve(opts.evalsRoot) : resolveEvalsRoot();
  const candidates = [
    resolve(evalsRoot, '../dsh-workbench/cordis.patch.yml'),
    resolve(evalsRoot, '../cordis.patch.yml'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function defaultRouteStateFile(): string {
  return join(tmpdir(), 'dsh-eval-route-rotate-state.txt');
}

function selectionForRoute(selection: RouteSelection, route: RouteId): RouteSelection {
  return { ...selection, route };
}

function routeApiKey(route: RouteId, keyPaths?: Partial<RouteKeyPaths>): string | undefined {
  const path = { ...defaultRouteKeyPaths(), ...(keyPaths ?? {}) }[route];
  try {
    if (!statSync(path).isFile()) return undefined;
    const content = readFileSync(path, 'utf8').trim();
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds the CLI invocation for an A/B arm with symmetric prompts and fail-fast validation.
 */
export function buildArmInvocation(
  task: BenchmarkTask,
  arm: AbArm,
  runner: AbRunnerKind,
  opts: BuildArmInvocationOptions = {},
): ArmInvocation {
  // Keep prompts identical across control and treatment to avoid prompt asymmetry bias.
  const prompt = task.prompt;

  if (runner === 'codex') {
    if (opts.allowCodexBaseline !== true) {
      throw new Error(
        'Codex runner does not load DSH Workbench plugins and cannot isolate Workbench tool effects; pass --runner dsh or set --allow-codex-baseline explicitly for pure prompt baseline runs.',
      );
    }
    const args = ['exec', '--ephemeral', '--sandbox', 'workspace-write', '--json'];
    if (opts.armDir) args.push('-C', opts.armDir);
    if (opts.model) args.push('--model', opts.model);
    args.push('-');
    return {
      runner,
      prompt,
      args,
      workbenchPatchPath: null,
    };
  }

  let workbenchPatchPath: string | null = null;
  if (arm === 'treatment') {
    const resolvedPatch = resolveWorkbenchPatchPath({
      patchPath: opts.patchPath,
      evalsRoot: opts.evalsRoot,
    });
    if (!resolvedPatch) {
      const evalsRoot = opts.evalsRoot ? resolve(opts.evalsRoot) : resolveEvalsRoot();
      const expected = opts.patchPath?.trim()
        ? resolve(opts.patchPath)
        : `${resolve(evalsRoot, '../dsh-workbench/cordis.patch.yml')} or ${resolve(evalsRoot, '../cordis.patch.yml')}`;
      throw new Error(
        `DSH treatment arm requires a valid cordis.patch.yml, but none was found (expected: ${expected}). Pass --patch <path> to specify it explicitly.`,
      );
    }
    workbenchPatchPath = resolvedPatch;
  }

  // Matches DSH 0.2.1 CLI: `dsh --profile headless [--patch <path>] --json -` (prompt via stdin, cwd on process).
  const args = ['--profile', 'headless'];
  if (workbenchPatchPath) args.push('--patch', workbenchPatchPath);

  let route: RouteMetadata | undefined;
  if (opts.autoRoute === true || opts.routeSelection) {
    const selection =
      opts.routeSelection ??
      selectCostAwareRoute({
        now: opts.routeNow,
        keyPaths: opts.routeKeyPaths,
        stateFile: opts.routeStateFile ?? defaultRouteStateFile(),
        failedRoutes: opts.routeFailedRoutes,
        routeOverlayPaths: opts.routeOverlayPaths,
        commitRotation: false,
      });
    route = { route: selection.route, window: selection.window, hour: selection.hour };
    let overlay: string | undefined;
    try {
      overlay = resolveRouteOverlayPath(selection.route, opts.routeOverlayPaths);
    } catch {
      // An invalid explicit overlay is unavailable; a valid provider key can still serve this route.
    }
    if (overlay) args.push('--patch', overlay);
    if (!overlay && !routeApiKey(selection.route, opts.routeKeyPaths)) {
      throw new Error('ROUTE_UNCONFIGURED: ' + selection.route + ' has neither a deployed overlay nor a non-empty provider key');
    }
  }
  args.push('--json', '-');

  return {
    runner,
    prompt,
    args,
    workbenchPatchPath,
    route,
  };
}

async function runShell(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 180_000): Promise<{ exitCode: number; output: string }> {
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

function findLatestSessionJsonl(dshHome: string): string | undefined {
  const sessionsDir = join(dshHome, 'sessions');
  if (!existsSync(sessionsDir)) return undefined;
  const stack = [sessionsDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === 'session.v4.jsonl') return full;
    }
  }
  return undefined;
}

async function prepareArmWorkspace(task: BenchmarkTask, armDir: string, cacheDir: string): Promise<void> {
  mkdirSync(armDir, { recursive: true });
  if (task.kind === 'greenfield') {
    if (!task.starterPath) {
      throw new Error(`Greenfield task ${task.id} missing starterPath`);
    }
    const srcDir = join(resolveEvalsRoot(), task.starterPath);
    cpSync(srcDir, armDir, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: armDir });
    await execFileAsync('git', ['config', 'user.email', 'eval@dsh-workbench.local'], { cwd: armDir });
    await execFileAsync('git', ['config', 'user.name', 'DSH Eval'], { cwd: armDir });
    await execFileAsync('git', ['add', '.'], { cwd: armDir });
    await execFileAsync('git', ['commit', '-m', 'chore: starter baseline'], { cwd: armDir });
    return;
  }

  const fetched = await fetchPublicRepo(task, cacheDir);
  cpSync(fetched.targetDir, armDir, { recursive: true });
}

export interface CliExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Optional only so injected test doubles can omit it; the real spawner always sets it. */
  timedOut?: boolean;
}

export async function spawnCliWithPrompt(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  prompt: string,
  timeoutMs: number,
): Promise<CliExecutionResult & { timedOut: boolean }> {
  return await new Promise((resolvePromise) => {
    const child = spawn(bin, [...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number, extraError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      const stderr = Buffer.concat(errChunks).toString('utf8');
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: (extraError ? stderr + '\n' + extraError : stderr).trim(),
        timedOut,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      // A child that ignores SIGTERM must not leave the benchmark hanging forever.
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
      killTimer.unref();
    }, timeoutMs);
    let killTimer: NodeJS.Timeout;
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
    child.stdin.end(prompt, 'utf8');
  });
}

export type CliSpawn = typeof spawnCliWithPrompt;

interface ArmCliContext {
  armDir: string;
  dshHome: string;
  routeSelection?: RouteSelection;
  secrets?: readonly string[];
  spawnCli?: CliSpawn;
  manageRouteFallback?: boolean;
  /** Shares credentials loaded at runtime with an enclosing paired fallback transaction. */
  rememberSecret?: (secret: string) => void;
}

const DEFAULT_TIMEOUT_MS = 420_000;

function parseTimeoutMs(raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
    throw new Error('--timeout-ms requires an integer in [1, 2147483647]');
  }
  return n;
}

function saveArmEvents(
  outDir: string,
  taskId: string,
  arm: AbArm,
  stdout: string,
  redactText: (value: string) => string,
): void {
  const lines: string[] = [];
  const secretKey = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|cookie)$|^token$/i;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // 丢弃超时截断末行或非 JSON 诊断文本
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    lines.push(
      JSON.stringify(event, (key, value: unknown) => {
        if (secretKey.test(key)) return '[REDACTED]';
        return typeof value === 'string' ? redactText(value) : value;
      }),
    );
  }
  mkdirSync(outDir, { recursive: true });
  const filename = `${encodeURIComponent(taskId)}-${arm}.events.jsonl`;
  writeFileSync(join(outDir, filename), lines.length ? `${lines.join('\n')}\n` : '', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/** Executes the real CLI wiring for one arm, including route-specific argv/env and fallback. */
export async function executeArmCli(
  task: BenchmarkTask,
  arm: AbArm,
  runner: AbRunnerKind,
  opts: RunPairedAbOptions,
  context: ArmCliContext,
): Promise<{ invocation: ArmInvocation; cliRes: CliExecutionResult; secrets: string[] }> {
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: context.dshHome,
    DSH_TELEMETRY_MODE: 'DISABLED',
  };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cliBin = runner === 'codex' ? DEFAULT_CODEX_BIN : 'dsh';
  const spawnCli = context.spawnCli ?? spawnCliWithPrompt;
  const secrets = new Set<string>(context.secrets ?? []);
  const rememberEnvironmentSecrets = (env: NodeJS.ProcessEnv): void => {
    for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']) {
      const value = env[name]?.trim();
      if (value) {
        secrets.add(value);
        context.rememberSecret?.(value);
      }
    }
  };
  const safeCliRes = (cliRes: CliExecutionResult): CliExecutionResult => ({
    ...cliRes,
    stdout: redactSecrets(cliRes.stdout, [...secrets]),
    stderr: redactSecrets(cliRes.stderr, [...secrets]),
  });
  const withRouteEnvironment = (env: NodeJS.ProcessEnv, route: RouteId, window: Utc8Window): NodeJS.ProcessEnv => {
    const routed: NodeJS.ProcessEnv = { ...env };
    for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']) delete routed[name];
    Object.assign(routed, buildRouteEnvironment(route, window, { keyPaths: opts.routeKeyPaths }));
    rememberEnvironmentSecrets(routed);
    return routed;
  };
  const build = (selection?: RouteSelection): ArmInvocation => buildArmInvocation(task, arm, runner, {
    armDir: context.armDir,
    model: opts.model,
    patchPath: opts.patchPath,
    allowCodexBaseline: opts.allowCodexBaseline,
    autoRoute: opts.autoRoute,
    routeNow: opts.routeNow,
    routeKeyPaths: opts.routeKeyPaths,
    routeStateFile: opts.routeStateFile,
    routeFailedRoutes: opts.routeFailedRoutes,
    routeOverlayPaths: opts.routeOverlayPaths,
    routeSelection: selection,
  });

  if (runner !== 'dsh' || (opts.autoRoute !== true && context.routeSelection === undefined)) {
    const invocation = build(context.routeSelection);
    const env = invocation.route
      ? withRouteEnvironment(baseEnv, invocation.route.route, invocation.route.window)
      : baseEnv;
    try {
      const cliRes = await spawnCli(cliBin, invocation.args, context.armDir, env, invocation.prompt, timeoutMs);
      if (opts.outputDir) {
        saveArmEvents(opts.outputDir, task.id, arm, cliRes.stdout, (v) => redactSecrets(v, [...secrets]));
      }
      return { invocation, cliRes: safeCliRes(cliRes), secrets: [...secrets] };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      throw new Error(redactSecrets(message, [...secrets]));
    }
  }

  const stateFile = opts.routeStateFile ?? defaultRouteStateFile();
  // Direct callers reserve their pair member inside the same lock as the cursor update.
  const initial = context.routeSelection ?? selectCostAwareRoute({
    now: opts.routeNow,
    keyPaths: opts.routeKeyPaths,
    stateFile,
    failedRoutes: opts.routeFailedRoutes,
    routeOverlayPaths: opts.routeOverlayPaths,
    commitRotation: true,
  });
  const result = await executeWithRouteFallback({
    routes: context.manageRouteFallback === false ? [initial.route] : initial.candidates,
    selection: {
      now: opts.routeNow,
      keyPaths: opts.routeKeyPaths,
      stateFile,
      routeOverlayPaths: opts.routeOverlayPaths,
    },
    secrets: [...secrets],
    commitOnSuccess: context.routeSelection !== undefined && context.manageRouteFallback !== false,
    run: async (route, { rememberSecret }) => {
      const selection = selectionForRoute(initial, route);
      const invocation = build(selection);
      const env = withRouteEnvironment(baseEnv, route, selection.window);
      for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']) {
        const value = env[name];
        if (value) rememberSecret(value);
      }
      const providerKey = route === 'ollama' ? env.OLLAMA_API_KEY : route === 'deepseek' ? env.DEEPSEEK_API_KEY : env.OPENAI_API_KEY;
      let hasRouteOverlay = false;
      try { hasRouteOverlay = resolveRouteOverlayPath(route, opts.routeOverlayPaths) !== undefined; } catch { /* Key-based fallback remains usable. */ }
      if (!hasRouteOverlay && !providerKey?.trim()) {
        throw new Error('ROUTE_UNCONFIGURED: ' + route + ' received neither a route overlay nor a provider key');
      }
      const cliRes = await spawnCli(cliBin, invocation.args, context.armDir, env, invocation.prompt, timeoutMs);
      if (opts.outputDir) {
        saveArmEvents(opts.outputDir, task.id, arm, cliRes.stdout, (v) => redactSecrets(v, [...secrets]));
      }
      if (cliRes.timedOut === true) {
        throw new Error('CLI timeout after ' + timeoutMs + 'ms (ETIMEDOUT)\n' + cliRes.stdout + '\n' + cliRes.stderr);
      }
      if (cliRes.exitCode !== 0) {
        throw new Error('CLI exited ' + cliRes.exitCode + '\n' + cliRes.stdout + '\n' + cliRes.stderr);
      }
      return { invocation, cliRes: safeCliRes(cliRes), secrets: [...secrets] };
    },
  });
  return { ...result.value, secrets: [...secrets] };
}

async function executeArm(
  task: BenchmarkTask,
  arm: AbArm,
  runner: AbRunnerKind,
  opts: RunPairedAbOptions,
  sandboxRoot: string,
  routeSelection?: RouteSelection,
  secrets: readonly string[] = [],
  manageRouteFallback = true,
  rememberSecret?: (secret: string) => void,
): Promise<ArmOutcome> {
  const armDir = join(sandboxRoot, arm, 'workspace');
  const dshHome = join(sandboxRoot, arm, 'dsh-home');
  // A fallback retry starts from a clean workspace and session, never the failed attempt's edits.
  rmSync(armDir, { recursive: true, force: true });
  rmSync(dshHome, { recursive: true, force: true });
  mkdirSync(dshHome, { recursive: true });

  await prepareArmWorkspace(task, armDir, opts.cacheDir ?? DEFAULT_BENCH_CACHE_DIR);

  const logPath = join(sandboxRoot, arm, 'events.jsonl');
  const start = Date.now();
  const execution = await executeArmCli(task, arm, runner, opts, {
    armDir,
    dshHome,
    routeSelection,
    secrets,
    manageRouteFallback,
    rememberSecret,
    spawnCli: opts.spawnCli,
  });
  const { invocation, cliRes } = execution;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_MODE: 'DISABLED',
  };
  // Include secrets injected for every attempt and the verifier environment, even if a file changed mid-run.
  const allSecrets = new Set<string>([...secrets, ...execution.secrets]);
  if (invocation.route) {
    for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']) delete env[name];
    Object.assign(env, buildRouteEnvironment(invocation.route.route, invocation.route.window, { keyPaths: opts.routeKeyPaths }));
    for (const name of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']) {
      const value = env[name]?.trim();
      if (value) {
        allSecrets.add(value);
        rememberSecret?.(value);
      }
    }
  }
  const redact = (text: string): string => redactSecrets(text, [...allSecrets]);
  const exitCode = cliRes.exitCode;
  writeFileSync(logPath, redact(`${cliRes.stdout}\n${cliRes.stderr}`.trim()), 'utf8');

  const durationMs = Date.now() - start;
  const smokeRaw = await runShell(task.smokeCommand, armDir, env, 60_000);
  const verifyRaw = await runShell(task.verifyCommand, armDir, env, 120_000);
  const smokeRes = { ...smokeRaw, output: redact(smokeRaw.output) };
  const verifyRes = { ...verifyRaw, output: redact(verifyRaw.output) };

  let unifiedDiff = '';
  try {
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD'], {
      cwd: armDir,
      maxBuffer: 16 * 1024 * 1024,
    });
    unifiedDiff = stdout;
  } catch {
    unifiedDiff = '';
  }

  const sessionJsonl = runner === 'dsh' ? findLatestSessionJsonl(dshHome) : undefined;
  const jsonlContent = redact(sessionJsonl
    ? readFileSync(sessionJsonl, 'utf8')
    : existsSync(logPath)
      ? readFileSync(logPath, 'utf8')
      : '');

  const sqliteCandidate = join(dshHome, 'orchestrator.sqlite');
  const trajectory = analyzeTrajectory({
    jsonlContent,
    sqliteDb: existsSync(sqliteCandidate) ? sqliteCandidate : undefined,
  });

  const workbenchToolCalls = countWorkbenchToolCalls(trajectory.toolCounts);

  let judge: JudgeDiffResult | undefined;
  if (opts.withJudge) {
    try {
      const judged = await judgeDiffWithCodex({
        taskId: task.id,
        cwd: armDir,
        taskPrompt: redact(task.prompt),
        unifiedDiff: redact(unifiedDiff),
        verifierPassed: verifyRes.exitCode === 0,
        verifierOutput: verifyRes.output,
        model: opts.judgeModel,
      });
      judge = JSON.parse(redact(JSON.stringify(judged.parsed))) as JudgeDiffResult;
    } catch (error) {
      throw new Error(redact(error instanceof Error ? error.message : String(error)));
    }
  }

  return {
    arm,
    workDir: armDir,
    dshHome,
    runner,
    exitCode,
    durationMs,
    smokePassed: smokeRes.exitCode === 0,
    verifyPassed: verifyRes.exitCode === 0,
    verifyOutput: verifyRes.output,
    diffBytes: Buffer.byteLength(unifiedDiff, 'utf8'),
    workbenchPatchPath: invocation.workbenchPatchPath,
    workbenchToolCalls,
    trajectory,
    route: invocation.route,
    judge,
  };
}

export function renderPairedAbMarkdown(task: BenchmarkTask, control: ArmOutcome, treatment: ArmOutcome): string {
  const lines = [
    `# Paired A/B Evaluation: \`${task.id}\``,
    '',
    `- **Title**: ${task.title}`,
    `- **Domain / Languages**: ${task.domain} (${task.languages.join(', ')})`,
    `- **Runner**: \`${control.runner}\``,
    '',
    '| Metric | Control | Treatment |',
    '|---|---:|---:|',
    `| Smoke Passed | ${control.smokePassed} | ${treatment.smokePassed} |`,
    `| Verify Passed | ${control.verifyPassed} | ${treatment.verifyPassed} |`,
    `| Duration (ms) | ${control.durationMs} | ${treatment.durationMs} |`,
    `| Diff Bytes | ${control.diffBytes} | ${treatment.diffBytes} |`,
    `| Workbench Patch | ${control.workbenchPatchPath ?? 'none'} | ${treatment.workbenchPatchPath ?? 'none'} |`,
    `| Workbench Tool Calls | ${control.workbenchToolCalls} | ${treatment.workbenchToolCalls} |`,
    `| Exploratory Bash Search Calls | ${control.trajectory.toolPrecision?.bashSearchCalls ?? 0} | ${treatment.trajectory.toolPrecision?.bashSearchCalls ?? 0} |`,
    `| Phase Appropriateness Score | ${((control.trajectory.toolPrecision?.phaseAppropriateness.score ?? 0) * 100).toFixed(1)}% | ${((treatment.trajectory.toolPrecision?.phaseAppropriateness.score ?? 0) * 100).toFixed(1)}% |`,
    `| Explore Before Edit | ${control.trajectory.exploreBeforeEdit.passed} | ${treatment.trajectory.exploreBeforeEdit.passed} |`,
    `| Total Tool Calls | ${control.trajectory.totalToolCalls} | ${treatment.trajectory.totalToolCalls} |`,
    `| Output Tokens | ${control.trajectory.outputTokens ?? 'n/a'} | ${treatment.trajectory.outputTokens ?? 'n/a'} |`,
    `| Uncached Input Tokens | ${control.trajectory.uncachedInputTokens ?? Math.max(0, control.trajectory.prefixCache.totalInputTokens - control.trajectory.prefixCache.cachedInputTokens)} | ${treatment.trajectory.uncachedInputTokens ?? Math.max(0, treatment.trajectory.prefixCache.totalInputTokens - treatment.trajectory.prefixCache.cachedInputTokens)} |`,
    `| Wasted Call Rate | ${(control.trajectory.wastedCallRate * 100).toFixed(1)}% | ${(treatment.trajectory.wastedCallRate * 100).toFixed(1)}% |`,
    `| Max Tools / Turn | ${control.trajectory.maxToolsPerTurn} | ${treatment.trajectory.maxToolsPerTurn} |`,
    `| Prefix Cache Hit Rate | ${(control.trajectory.prefixCache.hitRate * 100).toFixed(1)}% | ${(treatment.trajectory.prefixCache.hitRate * 100).toFixed(1)}% |`,
    `| Non-Compaction Replaces | ${control.trajectory.prefixCache.nonCompactionReplaceCount} | ${treatment.trajectory.prefixCache.nonCompactionReplaceCount} |`,
    `| Tool Output >16KiB | ${control.trajectory.toolOutputBytes.over16KiBCount} | ${treatment.trajectory.toolOutputBytes.over16KiBCount} |`,
  ];

  if (control.route || treatment.route) {
    const controlRoute = control.route
      ? control.route.route + ' (' + control.route.window + ', h=' + control.route.hour + ')'
      : 'none';
    const treatmentRoute = treatment.route
      ? treatment.route.route + ' (' + treatment.route.window + ', h=' + treatment.route.hour + ')'
      : 'none';
    lines.splice(
      5,
      0,
      '- **Route (UTC+8 window)**: control ' + controlRoute + '; treatment ' + treatmentRoute,
    );
  }

  if (control.judge || treatment.judge) {
    lines.push(
      `| Judge Overall (0-10) | ${control.judge?.overall ?? 'n/a'} | ${treatment.judge?.overall ?? 'n/a'} |`,
      `| Judge Attribution | ${control.judge?.attribution ?? 'n/a'} | ${treatment.judge?.attribution ?? 'n/a'} |`,
    );
  }

  lines.push(
    '',
    '## Control Trajectory',
    '',
    renderTrajectoryMarkdown(control.trajectory),
    '## Treatment Trajectory',
    '',
    renderTrajectoryMarkdown(treatment.trajectory),
  );

  return lines.join('\n');
}

export async function runPairedAb(opts: RunPairedAbOptions): Promise<PairedAbReport> {
  const manifest = loadManifest();
  const task = manifest.tasks.find((t) => t.id === opts.taskId);
  if (!task) {
    throw new Error(`Unknown benchmark task: ${opts.taskId}`);
  }

  const runner: AbRunnerKind = opts.runner ?? 'dsh';
  // Select the route once so both arms run against the same provider route.
  const routeSelection: RouteSelection | undefined =
    runner === 'dsh' && (opts.autoRoute === true || opts.routeOverride)
      ? (() => {
          const base = selectCostAwareRoute({
            now: opts.routeNow,
            keyPaths: opts.routeKeyPaths,
            stateFile: opts.routeStateFile ?? defaultRouteStateFile(),
            failedRoutes: opts.routeFailedRoutes,
            routeOverlayPaths: opts.routeOverlayPaths,
            commitRotation: !opts.routeOverride,
          });
          return opts.routeOverride
            ? { ...base, route: opts.routeOverride, candidates: [opts.routeOverride] }
            : base;
        })()
      : undefined;
  // Fail fast before creating temp directories or executing either arm.
  buildArmInvocation(task, 'control', runner, { ...opts, routeSelection });
  buildArmInvocation(task, 'treatment', runner, { ...opts, routeSelection });

  // Isolate control and treatment into separate opaque sandboxes so sibling arms can never inspect each other.
  const controlSandbox = mkdtempSync(join(tmpdir(), `dsh-work-c-`));
  const treatmentSandbox = mkdtempSync(join(tmpdir(), `dsh-work-t-`));

  try {
    const secrets = routeSelection ? collectRouteSecrets({ keyPaths: opts.routeKeyPaths }) : [];
    const runBoth = async (selection: RouteSelection | undefined, rememberSecret?: (secret: string) => void) => {
      const results = await Promise.allSettled([
        executeArm(task, 'control', runner, opts, controlSandbox, selection, secrets, false, rememberSecret),
        executeArm(task, 'treatment', runner, opts, treatmentSandbox, selection, secrets, false, rememberSecret),
      ]);
      const failed = results.find((item) => item.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      return {
        control: (results[0] as PromiseFulfilledResult<ArmOutcome>).value,
        treatment: (results[1] as PromiseFulfilledResult<ArmOutcome>).value,
      };
    };
    const paired = routeSelection
      ? (await executeWithRouteFallback({
          routes: routeSelection.candidates,
          selection: {
            now: opts.routeNow,
            keyPaths: opts.routeKeyPaths,
            stateFile: opts.routeStateFile ?? defaultRouteStateFile(),
            routeOverlayPaths: opts.routeOverlayPaths,
          },
          secrets,
          commitOnSuccess: false,
          run: async (route, { rememberSecret }) => runBoth(selectionForRoute(routeSelection, route), rememberSecret),
        })).value
      : await runBoth(undefined);
    const { control, treatment } = paired;
    const markdown = renderPairedAbMarkdown(task, control, treatment);

    let reportPath: string | undefined;
    if (opts.outputDir) {
      mkdirSync(opts.outputDir, { recursive: true });
      reportPath = join(opts.outputDir, `${task.id}-${runner}-ab.md`);
      writeFileSync(reportPath, markdown, 'utf8');
    }

    if (opts.recordHistory !== false && !opts.spawnCli) {
      const gitSha = detectWorkbenchGitSha(resolveEvalsRoot());
      const trialNum = opts.trials ?? 1;
      for (const armRes of [control, treatment]) {
        recordEvalRun({
          gitSha,
          suite: 'ab',
          taskId: task.id,
          arm: armRes.arm,
          trial: trialNum,
          route: armRes.route?.route ?? '',
          passed: armRes.verifyPassed,
          smokePassed: armRes.smokePassed,
          durationMs: armRes.durationMs,
          turns: armRes.trajectory.turns,
          totalToolCalls: armRes.trajectory.totalToolCalls,
          wbToolCalls: armRes.workbenchToolCalls,
          bashCalls: armRes.trajectory.toolPrecision.bashCalls,
          bashSearchCalls: armRes.trajectory.toolPrecision.bashSearchCalls,
          wastedCallRate: armRes.trajectory.wastedCallRate,
          outputTokens: armRes.trajectory.outputTokens ?? null,
          reasoningTokens: armRes.trajectory.reasoningTokens ?? null,
          uncachedInputTokens: armRes.trajectory.uncachedInputTokens,
          cacheHitRate: armRes.trajectory.prefixCache.hitRate,
          diffBytes: armRes.diffBytes,
          phaseScore: armRes.trajectory.toolPrecision.phaseAppropriateness.score,
          metrics: {
            toolCounts: armRes.trajectory.toolCounts,
            phaseAppropriateness: armRes.trajectory.toolPrecision.phaseAppropriateness,
          },
        });
      }
    }

    const report: PairedAbReport = {
      taskId: task.id,
      runner,
      control,
      treatment,
      markdown,
      reportPath,
    };
    if (control.route) {
      report.route = {
        route: control.route.route,
        window: control.route.window,
        hour: control.route.hour,
      };
    }
    return report;
  } finally {
    if (!opts.keepWorkdirs) {
      rmSync(controlSandbox, { recursive: true, force: true });
      rmSync(treatmentSandbox, { recursive: true, force: true });
    }
  }
}

function parseRouteNow(raw: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!match) throw new Error('invalid --route-now timestamp: ' + raw);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]! ||
      hour > 23 || minute > 59 || second > 59) {
    throw new Error('invalid --route-now calendar timestamp: ' + raw);
  }
  let offsetMinutes = 0;
  if (match[8] !== 'Z') {
    const offsetHour = Number(match[8]!.slice(1, 3));
    const offsetMinute = Number(match[8]!.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) throw new Error('invalid --route-now timestamp: ' + raw);
    offsetMinutes = (offsetHour * 60 + offsetMinute) * (match[8]!.startsWith('-') ? -1 : 1);
  }
  // Reconstruct the literal wall clock in UTC, apply its offset, and require exact round-trip.
  const wallClock = new Date(0);
  wallClock.setUTCFullYear(year, month - 1, day);
  wallClock.setUTCHours(hour, minute, second, millisecond);
  const parsed = new Date(wallClock.getTime() - offsetMinutes * 60_000);
  if (Number.isNaN(parsed.getTime())) throw new Error('invalid --route-now timestamp: ' + raw);
  return parsed;
}

export function parseCliArgs(argv: string[]): RunPairedAbOptions {
  let taskId = '';
  let runner: AbRunnerKind = 'dsh';
  let model: string | undefined;
  let patchPath: string | undefined;
  let allowCodexBaseline = false;
  let judgeModel: string | undefined;
  let withJudge = false;
  let outputDir: string | undefined;
  let timeoutMs: number | undefined;
  let keepWorkdirs = false;
  let autoRoute = false;
  let routeOverride: RouteId | undefined;
  let routeStateFile: string | undefined;
  let routeNow: Date | undefined;
  let trials = 1;
  let recordHistory = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--task' && argv[i + 1]) {
      taskId = argv[++i]!;
    } else if (arg === '--runner' && (argv[i + 1] === 'dsh' || argv[i + 1] === 'codex')) {
      runner = argv[++i] as AbRunnerKind;
    } else if (arg === '--model' && argv[i + 1]) {
      model = argv[++i];
    } else if (arg === '--patch' && argv[i + 1]) {
      patchPath = resolve(argv[++i]!);
    } else if (arg === '--allow-codex-baseline') {
      allowCodexBaseline = true;
    } else if (arg === '--judge-model' && argv[i + 1]) {
      judgeModel = argv[++i];
    } else if (arg === '--judge') {
      withJudge = true;
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outputDir = resolve(argv[++i]!);
    } else if (arg === '--timeout-ms') {
      timeoutMs = parseTimeoutMs(argv[++i]);
    } else if (arg === '--trials' && argv[i + 1]) {
      trials = Math.max(1, Math.min(10, Number.parseInt(argv[++i]!, 10) || 1));
    } else if (arg === '--no-record') {
      recordHistory = false;
    } else if (arg === '--keep-workdirs') {
      keepWorkdirs = true;
    } else if (arg === '--auto-route') {
      autoRoute = true;
    } else if (arg === '--route' && argv[i + 1]) {
      routeOverride = argv[++i] as RouteId;
    } else if (arg === '--route-state-file' && argv[i + 1]) {
      routeStateFile = resolve(argv[++i]!);
    } else if (arg === '--route-now') {
      const raw = argv[i + 1];
      if (!raw || raw.startsWith('--')) {
        throw new Error('--route-now requires a timestamp value');
      }
      i += 1;
      if (!/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(raw)) {
        if (/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(raw)) {
          throw new Error('invalid --route-now timestamp: ' + raw);
        }
        throw new Error('--route-now requires an explicit timezone offset (Z or +/-HH:MM): ' + raw);
      }
      routeNow = parseRouteNow(raw);
    } else {
      throw new Error('unexpected argument: ' + arg);
    }
  }

  if (!taskId) {
    throw new Error(
      'Usage: run-ab --task <id> [--runner dsh|codex] [--patch <path>] [--allow-codex-baseline] [--model <m>] [--judge] [--out-dir <dir>] [--timeout-ms <ms>] [--trials <k>] [--no-record]',
    );
  }
  return {
    taskId,
    runner,
    model,
    patchPath,
    allowCodexBaseline,
    withJudge,
    judgeModel,
    outputDir,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(trials !== 1 ? { trials } : {}),
    ...(!recordHistory ? { recordHistory: false } : {}),
    keepWorkdirs,
    autoRoute,
    ...(routeOverride ? { routeOverride } : {}),
    routeStateFile,
    routeNow,
  };
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  const totalTrials = opts.trials ?? 1;
  (async () => {
    const controlPasses: boolean[] = [];
    const treatmentPasses: boolean[] = [];
    for (let t = 1; t <= totalTrials; t += 1) {
      const trialOpts: RunPairedAbOptions = {
        ...opts,
        trials: t,
        ...(totalTrials > 1 && opts.outputDir ? { outputDir: join(opts.outputDir, `trial-${t}`) } : {}),
      };
      const res = await runPairedAb(trialOpts);
      controlPasses.push(res.control.verifyPassed);
      treatmentPasses.push(res.treatment.verifyPassed);
      console.log(res.markdown);
      if (res.reportPath) {
        console.log(`Report saved to ${res.reportPath}`);
      }
    }
    if (totalTrials > 1) {
      console.log(
        [
          `## Multi-Trial Reliability Summary (k=${totalTrials})`,
          `- Control: pass@1=${(computePassAtK(controlPasses, 1) * 100).toFixed(1)}%, pass^${totalTrials}=${(computePassPowK(controlPasses, totalTrials) * 100).toFixed(1)}%`,
          `- Treatment: pass@1=${(computePassAtK(treatmentPasses, 1) * 100).toFixed(1)}%, pass^${totalTrials}=${(computePassPowK(treatmentPasses, totalTrials) * 100).toFixed(1)}%`,
        ].join('\n'),
      );
    }
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
