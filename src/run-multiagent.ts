/**
 * Real Multi-Agent Concurrent Orchestration Eval Runner (Long-Horizon Ambiguous Goal).
 *
 * Compares:
 *   - Control: Vanilla DSH (`dsh --profile headless`, single agent, no workbench)
 *   - Treatment: Full `dsh --profile web` + `dsh-workbench` multi-agent pipeline:
 *       Advisor -> Epic DAG -> Concurrent Worktree Workers -> QualityGate -> Blind Reviewer -> Scribe -> Online Eval
 *
 * Both arms receive the EXACT same Long-Horizon Ambiguous Goal (no file-level recipe)
 * and are graded identically by the external hidden verifier.
 */
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadManifest, resolveEvalsRoot } from '../scripts/fetch-repos.js';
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
import { resolveWorkbenchPatchPath } from './run-ab.js';

const execFileAsync = promisify(execFile);

/** Long-horizon ambiguous business goals (deliberately omitting low-level file-by-file instructions). */
const AMBIGUOUS_GOALS: Readonly<Record<string, { title: string; goalPrompt: string }>> = {
  'biz-order-inventory-integration': {
    title: 'Long-Horizon Ambiguous Goal: Production-Harden Multi-Module Order Checkout Saga',
    goalPrompt: [
      'Our e-commerce order checkout platform has a starter implementation across gateway, orders, inventory, and shipping, and is currently failing under real production concurrency and downstream carrier rejections.',
      'Your long-horizon goal is to make the checkout service production-safe end-to-end while respecting the architecture module boundaries:',
      '- Concurrent checkouts competing for limited stock must NEVER oversell below zero and must use monotonic optimistic version control on inventory state; exhausted-stock checkout calls must resolve cleanly with a failed order status rather than crashing callers with unhandled exceptions.',
      '- If downstream shipping reservation fails after inventory was reserved, the order workflow must reliably compensate by releasing the reserved inventory and returning a compensated/failed order outcome so zero stock leaks.',
      '- Preserve clean layering across gateway, orders, inventory, and shipping (no reverse imports or layer bypasses) and ensure existing happy-path smoke behavior continues to pass.',
      'You are responsible for exploring the repository, identifying independent module boundaries and shared contracts, implementing the changes cleanly, and verifying edge cases.',
    ].join('\n'),
  },
  'biz-payment-ledger': {
    title: 'Long-Horizon Ambiguous Goal: Production-Harden Bank Payment Settlement Ledger',
    goalPrompt: [
      'Our bank settlement ledger starter spans API, ledger storage, and outbox delivery, and needs to be hardened for production financial correctness while strictly preserving module boundaries.',
      'Your long-horizon goal is to ensure:',
      '- Transfers execute as atomic double-entry SQLite transactions with full rollback on insufficient funds and transactional outbox event recording (zero partial state on failure).',
      '- Concurrent calls sharing an idempotency key replay identically once while conflicting payloads on the same key are rejected cleanly.',
      '- Sensitive card PAN / PCI data is masked in API responses and error messages across all failure and success paths.',
      'Explore the repository, establish explicit contracts across modules, implement, and verify thoroughly.',
    ].join('\n'),
  },
};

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

function spawnProc(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  stdinText: string | null,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolveDone) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: [stdinText === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr?.on('data', (c) => {
      stderr += c.toString();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 4000).unref();
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveDone({ exitCode: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut });
    });
    if (stdinText !== null && child.stdin) {
      child.stdin.end(stdinText);
    }
  });
}

async function initGreenfieldWorkspace(starterAbs: string, targetDir: string): Promise<void> {
  mkdirSync(targetDir, { recursive: true });
  cpSync(starterAbs, targetDir, { recursive: true });
  await execFileAsync('git', ['init'], { cwd: targetDir });
  await execFileAsync('git', ['config', 'user.email', 'eval@dsh-workbench.local'], { cwd: targetDir });
  await execFileAsync('git', ['config', 'user.name', 'DSH Eval'], { cwd: targetDir });
  await execFileAsync('git', ['add', '-A'], { cwd: targetDir });
  await execFileAsync('git', ['commit', '-m', 'chore: starter baseline'], { cwd: targetDir });
}

function parseHeadlessUsage(jsonl: string): { uncached: number; cacheRead: number; output: number } {
  let uncached = 0;
  let cacheRead = 0;
  let output = 0;
  for (const line of jsonl.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t) as { type?: string; phase?: string; usage?: Record<string, number> };
      if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
        uncached += ev.usage['inputTokens'] ?? 0;
        cacheRead += ev.usage['cacheReadTokens'] ?? 0;
        output += ev.usage['outputTokens'] ?? 0;
      }
    } catch {
      // ignore
    }
  }
  return { uncached, cacheRead, output };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let taskId = 'biz-order-inventory-integration';
  let routeOverride: RouteId | undefined;
  let outDir = '';
  let stageTimeoutMs = 240_000;
  let totalWebTimeoutMs = 1_200_000;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task' && argv[i + 1]) taskId = argv[++i]!;
    else if (a === '--route' && argv[i + 1]) routeOverride = argv[++i] as RouteId;
    else if (a === '--out-dir' && argv[i + 1]) outDir = resolve(argv[++i]!);
    else if (a === '--stage-timeout-ms' && argv[i + 1]) stageTimeoutMs = Number(argv[++i]!);
    else if (a === '--timeout-ms' && argv[i + 1]) totalWebTimeoutMs = Number(argv[++i]!);
    else throw new Error(`Unknown arg: ${a}`);
  }

  const goalSpec = AMBIGUOUS_GOALS[taskId];
  if (!goalSpec) {
    throw new Error(`Unsupported multi-agent task "${taskId}". Supported: ${Object.keys(AMBIGUOUS_GOALS).join(', ')}`);
  }
  if (outDir) mkdirSync(outDir, { recursive: true });

  const evalsRoot = resolveEvalsRoot();
  const manifest = loadManifest(join(evalsRoot, 'manifest.json'));
  const task = manifest.tasks.find((t) => t.id === taskId);
  if (!task || !task.starterPath) throw new Error(`Greenfield task ${taskId} not found`);

  const starterAbs = join(evalsRoot, task.starterPath);
  const workbenchPatchPath = resolveWorkbenchPatchPath({ evalsRoot });
  if (!workbenchPatchPath) throw new Error('dsh-workbench/cordis.patch.yml not found');

  const keyPaths = defaultRouteKeyPaths();
  const baseSel = selectCostAwareRoute({ keyPaths, commitRotation: true });
  const selection: RouteSelection = routeOverride ? { ...baseSel, route: routeOverride } : baseSel;
  const routeOverlayPath = resolveRouteOverlayPath(selection.route);
  const routeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...buildRouteEnvironment(selection.route, selection.window, { keyPaths }),
    DSH_TELEMETRY_MODE: 'DISABLED',
  };
  const secrets = collectRouteSecrets({ keyPaths });

  const sandboxRoot = mkdtempSync(join(tmpdir(), `dsh-multiagent-${taskId}-`));
  const controlWorkDir = join(sandboxRoot, 'control', 'workspace');
  const controlDshHome = join(sandboxRoot, 'control', 'dsh-home');
  const treatWorkDir = join(sandboxRoot, 'treatment', 'workspace');
  const treatDshHome = join(sandboxRoot, 'treatment', 'dsh-home');

  try {
    await Promise.all([
      initGreenfieldWorkspace(starterAbs, controlWorkDir),
      initGreenfieldWorkspace(starterAbs, treatWorkDir),
    ]);
    mkdirSync(controlDshHome, { recursive: true });
    mkdirSync(treatDshHome, { recursive: true });

    // Create driver config & Cordis overlay enabling worktree isolation + web-orchestrator-plugin
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const driverPluginJs = join(thisDir, 'web-orchestrator-plugin.js');
    const driverCfgPath = join(sandboxRoot, 'driver-config.json');
    const driverOutJson = join(sandboxRoot, 'multiagent-result.json');
    writeFileSync(
      driverCfgPath,
      JSON.stringify(
        {
          taskId,
          workspaceRoot: treatWorkDir,
          goalPrompt: goalSpec.goalPrompt,
          smokeCommand: task.smokeCommand,
          outJsonPath: driverOutJson,
          stageTimeoutMs,
          scribeTimeoutMs: 120_000,
          maxReworkRounds: 2,
        },
        null,
        2,
      ),
      'utf8',
    );

    const driverOverlayPath = join(sandboxRoot, 'multiagent-driver.patch.yml');
    writeFileSync(
      driverOverlayPath,
      [
        '- set:',
        '    dsh-workbench-roles-epic:',
        '      isolationMode: worktree',
        '      maxConcurrency: 2',
        '      defaultPlanOnly: true',
        '- insert:',
        '    - id: dsh-eval-multiagent-driver',
        `      name: ${JSON.stringify(driverPluginJs)}`,
        '      disabled: false',
        '',
      ].join('\n'),
      'utf8',
    );

    // Run Control (Vanilla DSH headless) and Treatment (Full `dsh --profile web` Multi-Agent Pipeline) in parallel!
    const controlArgs = ['--profile', 'headless'];
    if (routeOverlayPath) controlArgs.push('--patch', routeOverlayPath);
    controlArgs.push('--json', '-');

    const treatArgs = [
      '--profile',
      'web',
      '--patch',
      workbenchPatchPath,
      ...(routeOverlayPath ? ['--patch', routeOverlayPath] : []),
      '--patch',
      driverOverlayPath,
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
    ];

    const t0 = Date.now();
    const [controlProc, treatProc] = await Promise.all([
      spawnProc('dsh', controlArgs, controlWorkDir, { ...routeEnv, DSH_HOME: controlDshHome }, goalSpec.goalPrompt, 420_000).then(
        (r) => ({ ...r, durationMs: Date.now() - t0 }),
      ),
      spawnProc(
        'dsh',
        treatArgs,
        treatWorkDir,
        { ...routeEnv, DSH_HOME: treatDshHome, DSH_MULTIAGENT_EVAL_CONFIG: driverCfgPath },
        null,
        totalWebTimeoutMs,
      ).then((r) => ({ ...r, durationMs: Date.now() - t0 })),
    ]);

    const redactedControlEvents = redactSecrets(controlProc.stdout, secrets);
    const controlTraj = analyzeTrajectory({ jsonlContent: redactedControlEvents });
    const controlUsage = parseHeadlessUsage(redactedControlEvents);

    if (outDir) {
      writeFileSync(join(outDir, `${taskId}-multiagent-control.events.jsonl`), redactedControlEvents, {
        encoding: 'utf8',
        mode: 0o600,
      });
      writeFileSync(
        join(outDir, `${taskId}-multiagent-treatment.stderr.log`),
        redactSecrets(treatProc.stderr, secrets),
        'utf8',
      );
    }

    // Grade BOTH workspaces with the exact same external smoke & hidden verify-target.mjs!
    const [cSmoke, cVerify, tSmoke, tVerify] = await Promise.all([
      runShell(task.smokeCommand, controlWorkDir, routeEnv, 60_000),
      runShell(task.verifyCommand, controlWorkDir, routeEnv, 120_000),
      runShell(task.smokeCommand, treatWorkDir, routeEnv, 60_000),
      runShell(task.verifyCommand, treatWorkDir, routeEnv, 120_000),
    ]);

    const gitDiffBytes = async (cwd: string): Promise<number> => {
      try {
        const { stdout } = await execFileAsync('git', ['diff', 'HEAD~0', '--', 'src/'], { cwd });
        const { stdout: logDiff } = await execFileAsync('git', ['diff', 'HEAD~100..HEAD', '--', 'src/'], { cwd }).catch(
          async () => {
            const { stdout: rootCommit } = await execFileAsync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd });
            return execFileAsync('git', ['diff', rootCommit.trim(), '--', 'src/'], { cwd });
          },
        );
        return Buffer.byteLength(logDiff || stdout, 'utf8');
      } catch {
        return 0;
      }
    };
    const [cDiffBytes, tDiffBytes] = await Promise.all([gitDiffBytes(controlWorkDir), gitDiffBytes(treatWorkDir)]);

    const maData = existsSync(driverOutJson)
      ? (JSON.parse(redactSecrets(readFileSync(driverOutJson, 'utf8'), secrets)) as Record<string, any>)
      : { fatalError: `No driver output JSON written (exitCode=${treatProc.exitCode}, timedOut=${treatProc.timedOut})` };

    if (outDir) {
      writeFileSync(join(outDir, `${taskId}-multiagent-result.json`), JSON.stringify(maData, null, 2), 'utf8');
    }

    const sessions = Array.isArray(maData.sessions) ? (maData.sessions as Array<Record<string, any>>) : [];
    const tTotalTools = sessions.reduce((a, s) => a + Number(s.totalToolCalls ?? 0), 0);
    const tWbTools = sessions.reduce((a, s) => a + Number(s.workbenchToolCalls ?? 0), 0);
    const tUncached = sessions.reduce((a, s) => a + Number(s.uncachedInputTokens ?? 0), 0);
    const tCacheRead = sessions.reduce((a, s) => a + Number(s.cacheReadTokens ?? 0), 0);
    const tOutput = sessions.reduce((a, s) => a + Number(s.outputTokens ?? 0), 0);
    const pct = (c: number, u: number) => (c + u > 0 ? `${((c / (c + u)) * 100).toFixed(1)}%` : '0.0%');

    const md = [
      `# Full Multi-Agent Orchestration Eval (Long-Horizon Ambiguous Goal): \`${taskId}\``,
      '',
      `- **Goal**: ${goalSpec.title}`,
      `- **Route**: \`${selection.route}\``,
      `- **Treatment Pipeline**: Real \`dsh --profile web\` (\`sessionController\`) -> **Advisor** (\`epic_plan\`) -> **Concurrent Worktree Workers** -> **QualityGate** -> **Blind Reviewer** -> **Scribe** -> **Online Eval**`,
      '',
      '## Control (Vanilla DSH) vs Treatment (Full Multi-Agent Workbench)',
      '',
      '| Metric | Control (Vanilla DSH) | Treatment (Full Multi-Agent `dsh --profile web`) |',
      '|---|---:|---:|',
      `| Smoke Passed | ${cSmoke.exitCode === 0} | ${tSmoke.exitCode === 0} |`,
      `| **Target Verify Passed** | **${cVerify.exitCode === 0}** | **${tVerify.exitCode === 0}** |`,
      `| Wall-Clock Duration (ms) | ${controlProc.durationMs} | ${treatProc.durationMs} |`,
      `| Source Diff Bytes (\`src/\`) | ${cDiffBytes} | ${tDiffBytes} |`,
      `| Agent Sessions Spawned | 1 | **${sessions.length}** |`,
      `| Epic DAG Nodes / Parallel Waves | N/A | **${maData.epic?.nodeCount ?? 0} nodes / ${(maData.waves ?? []).length} wave(s)** |`,
      `| Isolated Git Worktrees Merged | 0 | **${maData.worktreesUsed ?? 0}** |`,
      `| QualityGate Verdict (Rework Rounds) | N/A | **${maData.qualityGate?.verdict ?? 'N/A'}** (${maData.reworkRounds ?? 0} rework) |`,
      `| Blind Reviewer Verdict (Graph Tools Called) | N/A | **${maData.reviewer?.verdict ?? 'N/A'}** (graph tools = **${maData.reviewer?.graphToolsCalled ?? 'N/A'}**) |`,
      `| Scribe Closure (ms / tools / WB tools) | N/A | ${maData.scribe ? `${maData.scribe.durationMs}ms / ${maData.scribe.totalToolCalls} / ${maData.scribe.workbenchToolCalls} WB` : 'N/A'} |`,
      `| Total Tool Calls (Workbench Tools) | ${controlTraj.totalToolCalls} (0) | ${tTotalTools} (**${tWbTools} WB**) |`,
      `| Uncached Input Tokens | ${controlUsage.uncached} | ${tUncached} |`,
      `| Prefix Cache Hit Rate | ${pct(controlUsage.cacheRead, controlUsage.uncached)} | ${pct(tCacheRead, tUncached)} |`,
      `| Output Tokens | ${controlUsage.output} | ${tOutput} |`,
      '',
      '## Per-Role Session Breakdown (Treatment)',
      '',
      '| Session ID | Role | Node | Duration (ms) | Tools (WB) | Uncached In | Cache Hit | Output | Timed Out |',
      '|---|---|---|---:|---:|---:|---:|---:|---|',
      ...sessions.map(
        (s) =>
          `| \`${s.sessionId}\` | ${s.role} | ${s.nodeId ?? '—'} | ${s.durationMs} | ${s.totalToolCalls} (${s.workbenchToolCalls}) | ${s.uncachedInputTokens} | ${pct(s.cacheReadTokens ?? 0, s.uncachedInputTokens ?? 0)} | ${s.outputTokens} | ${s.timedOut} |`,
      ),
      '',
      '## Epic DAG & Online Eval Bundle',
      '',
      '```json',
      JSON.stringify(
        {
          epic: maData.epic,
          waves: maData.waves,
          collisions: maData.collisions,
          qualityGate: maData.qualityGate,
          reviewer: maData.reviewer
            ? {
                verdict: maData.reviewer.verdict,
                postReviewFixTriggered: maData.reviewer.postReviewFixTriggered,
                graphToolsCalled: maData.reviewer.graphToolsCalled,
                workbenchCodeTools: maData.reviewer.workbenchCodeTools,
              }
            : null,
          onlineEvalBundle: maData.onlineEvalBundle,
          fatalError: maData.fatalError ?? null,
        },
        null,
        2,
      ),
      '```',
      '',
    ].join('\n');

    if (outDir) {
      const reportPath = join(outDir, `${taskId}-multiagent-ab.md`);
      writeFileSync(reportPath, md, 'utf8');
      console.log(`Report saved to ${reportPath}`);
    }
    console.log(md);
    if (cVerify.exitCode !== 0) console.error('Control verify output:\n' + cVerify.output);
    if (tVerify.exitCode !== 0) console.error('Treatment verify output:\n' + tVerify.output);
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
