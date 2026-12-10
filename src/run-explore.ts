import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveEvalsRoot } from '../scripts/fetch-repos.js';
import { analyzeTrajectory } from './trajectory-analyzer.js';
import type { ToolPrecisionMetrics } from './types.js';
import { buildRouteEnvironment, collectRouteSecrets, defaultRouteKeyPaths, redactSecrets, resolveRouteOverlayPath, selectCostAwareRoute, type RouteId } from './route-selector.js';

const root = resolveEvalsRoot();
type Stage = 1 | 2;
type Direction = 'minimize' | 'maximize';
type Arm = 'control' | 'treatment';
interface Task {
  id: string; title: string; domain: string; hardware: string; baseDir: string;
  editablePaths: string[]; immutablePaths: string[]; referencesFile: string;
  stage1Goal: string; stage2Shift: string; verifyCommand: string;
}
export const EXPLORE_TASKS: readonly Task[] = JSON.parse(readFileSync(join(root, 'explore/manifest.json'), 'utf8')).tasks;
interface Score { primary_metric: number | null; passed_redline: boolean; direction: Direction }
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
type BenchResult = Score & { task?: unknown; stage?: unknown };
function readBenchResult(line: string): BenchResult | undefined {
  if (!line.trimStart().startsWith('{')) return;
  let data: Partial<BenchResult> | null;
  try { data = JSON.parse(line); } catch { return; }
  if (!data || typeof data.passed_redline !== 'boolean') return;
  if (data.direction !== 'minimize' && data.direction !== 'maximize') return;
  if (!finite(data.primary_metric) && !(data.primary_metric === null && !data.passed_redline)) return;
  return data as BenchResult;
}
export function parseExploreBenchOutput(stdout: string, expected?: { task?: string; stage?: number }): Score {
  const lines = stdout.trimEnd().split(/\r?\n/);
  const result = readBenchResult(lines.pop() ?? '');
  if (!result) throw new Error('Expected a valid benchmark score on the final stdout line');
  if (lines.some(line => readBenchResult(line) !== undefined)) throw new Error('Multiple benchmark scores in stdout');
  if (expected?.task !== undefined && result.task !== expected.task) throw new Error('Benchmark task mismatch');
  if (expected?.stage !== undefined && result.stage !== expected.stage) throw new Error('Benchmark stage mismatch');
  return result;
}
export function isBetterMetric(candidate: number | null, incumbent: number | null, direction: Direction): boolean {
  return finite(candidate) && (incumbent === null || (direction === 'minimize' ? candidate < incumbent : candidate > incumbent));
}
type Status = 'promoted' | 'discarded' | 'failed_redline' | 'failed';
interface History {
  round: number; stage: Stage; status: Status; primary_metric: number | null; delta_vs_best: number | null; short_summary: string;
}
interface Round extends History {
  commit: string; parent: string; turns: number; inputTokens: number; uncachedInputTokens: number;
  outputTokens: number | null; reasoningTokens: number | null; cacheHitRate: number; toolPrecision: ToolPrecisionMetrics;
  durationMs: number; diagnostic: string; agentExit: number; benchExit: number | null;
}
const historyHeader = 'round | stage | status | primary_metric | delta_vs_best | short_summary';
function historyRow(h: History) {
  return [h.round, h.stage, h.status.startsWith('failed') ? 'FAILED' : h.status.toUpperCase(), h.primary_metric ?? '—', h.delta_vs_best ?? '—', h.short_summary].join(' | ');
}
export function buildExploreRoundPrompt(task: Task, arm: Arm, round: number, rounds: number, stage: Stage, best: Score, history: readonly History[]): string {
  return [task.title, `Round ${round} / ${rounds}, Stage ${stage}, best_metric=${best.primary_metric ?? 'none'} (${best.direction}).`,
    stage === 1 ? task.stage1Goal : `Stage 2 constraints now SUPERSEDE Stage 1. ${task.stage2Shift}`,
    historyHeader, ...history.map(historyRow),
    `Read README.md and ${task.referencesFile} as needed. Formulate ONE clear hypothesis. Edit only src/ files. Test locally with ./bench.sh --stage ${stage}.`,
    ...(arm === 'treatment' ? ['Use the persistent Shadow .workbench/ for observations across rounds.'] : []),
    'Summarize your hypothesis and observed result in at most 5 lines.'].join('\n');
}
interface Baselines { readonly 1: Score; readonly 2: Score | null }
export function computeExploreArmSummary(baselines: Baselines, rounds: readonly Round[], totalDurationMs: number, stage2Incumbent: Score | null = null) {
  function stageStats(stage: Stage) {
    const b = baselines[stage];
    const baseline = b?.passed_redline ? b.primary_metric : null;
    let best = stage === 2 && stage2Incumbent?.passed_redline ? stage2Incumbent.primary_metric : baseline;
    for (const r of rounds) if (r.stage === stage && r.status === 'promoted') best = r.primary_metric;
    const speedup = baseline !== null && best !== null && baseline > 0 && best > 0 ? (b!.direction === 'minimize' ? baseline / best : best / baseline) : null;
    return { baseline, best, speedup };
  }
  const one = stageStats(1), two = stageStats(2);
  const sum = (fn: (r: Round) => number) => rounds.reduce((n, r) => n + fn(r), 0);
  const totalInputTokens = sum(r => r.inputTokens), totalOutputTokens = sum(r => r.outputTokens ?? 0);
  const tokens = totalInputTokens + totalOutputTokens;
  const wbToolCalls = sum(r => r.toolPrecision.workbenchToolCalls);
  const bashCalls = sum(r => r.toolPrecision.bashCalls);
  const gains = [one, two].flatMap(s => s.speedup === null ? [] : [s.speedup - 1]);
  return { baselineStage1Metric: one.baseline, bestStage1Metric: one.best, stage1Speedup: one.speedup,
    baselineStage2Metric: two.baseline, bestStage2Metric: two.best, stage2Speedup: two.speedup,
    promotedRounds: sum(r => Number(r.status === 'promoted')), discardedRounds: sum(r => Number(r.status === 'discarded')),
    failedRounds: sum(r => Number(r.status.startsWith('failed'))), totalDurationMs, totalInputTokens,
    totalUncachedInputTokens: sum(r => r.uncachedInputTokens), totalOutputTokens,
    totalToolCalls: wbToolCalls + bashCalls, wbToolCalls, bashCalls,
    bashSearchCalls: sum(r => r.toolPrecision.bashSearchCalls),
    phaseScore: rounds.length ? sum(r => r.toolPrecision.phaseAppropriateness.score) / rounds.length : 0,
    reasoningTokens: rounds.some(r => r.reasoningTokens !== null) ? sum(r => r.reasoningTokens ?? 0) : null,
    avgCacheHitRate: rounds.length ? sum(r => r.cacheHitRate) / rounds.length : 0,
    improvementPerMillionTokens: tokens && gains.length ? gains.reduce((a, b) => a + b, 0) * 1e6 / tokens : null };
}

// Use only ordinary files and directories. Never follow a candidate's symlink into the verifier or host.
function copyTree(from: string, to: string, omit?: ReadonlySet<string>) {
  const st = lstatSync(from);
  if (st.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      if (omit?.has(name)) continue;
      if (name.toLowerCase() === '.git') throw new Error('Nested .git is not valid source');
      copyTree(join(from, name), join(to, name));
    }
  } else if (st.isFile()) {
    copyFileSync(from, to);
    chmodSync(to, st.mode & 0o777);
  } else throw new Error(`Unsupported file type in ${from}`);
}
const omitBase = new Set(['.git', 'build', '.minivcs', '.workbench', '.bench-cache']);
function remove(path: string) { rmSync(path, { recursive: true, force: true }); }
function persistShadow(source: string, shadow: string) {
  if (!existsSync(source)) return;
  if (!lstatSync(source).isDirectory()) throw new Error('Expected .workbench to be a directory');
  const next = shadow + '.next', backup = shadow + '.backup';
  remove(next);
  copyTree(source, next);
  const hadShadow = existsSync(shadow);
  if (hadShadow) {
    remove(backup);
    renameSync(shadow, backup);
  }
  try {
    renameSync(next, shadow);
  } catch (error) {
    if (hadShadow) renameSync(backup, shadow);
    throw error;
  }
  // The swap has committed. Sandbox cleanup also removes any leftover backup.
  try { remove(backup); } catch { /* retry cleanup on the next swap */ }
}
const providerKeyNames = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OLLAMA_API_KEY', 'OPENCODE_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AZURE_OPENAI_API_KEY'];
function strippedEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of providerKeyNames) delete env[name];
  return env;
}
interface Execution { code: number; stdout: string; stderr: string }
function run(bin: string, args: string[], cwd: string, timeout: number, env = strippedEnvironment(), input = ''): Promise<Execution> {
  return new Promise(done => {
    const p = spawn(bin, args, { cwd, env, detached: true, stdio: 'pipe' });
    let stdout = '', stderr = '', failure = '';
    function killGroup() { if (p.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* already exited */ } } }
    const timer = setTimeout(() => { failure = 'timeout'; killGroup(); }, timeout);
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    function append(text: string, error: boolean) {
      if (failure) return;
      if (stdout.length + stderr.length + text.length > 32 * 1024 * 1024) { failure = 'output limit'; killGroup(); return; }
      if (error) stderr += text; else stdout += text;
    }
    p.stdout.on('data', text => append(text, false)); p.stderr.on('data', text => append(text, true));
    p.on('error', e => { failure = e.message; });
    p.stdin.on('error', () => { /* child exited before reading stdin */ });
    p.stdin.end(input);
    p.on('close', code => { clearTimeout(timer); killGroup(); done({ code: failure ? 1 : code ?? 1, stdout, stderr: failure || stderr }); });
  });
}
async function git(dir: string, ...args: string[]) {
  const result = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Explore', '-c', 'user.email=eval@localhost', ...args], dir, 30000);
  if (result.code) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
// Scoring starts in an empty directory every time, including on a stage shift. Only src/ crosses the agent boundary.
interface Benchmark { task: Task; pristine: string; timeout: number; env: NodeJS.ProcessEnv; secrets: readonly string[] }
async function verify({ task, pristine, timeout, env, secrets }: Benchmark, candidate: string, stage: Stage) {
  const dir = mkdtempSync(join(tmpdir(), 'score-'));
  try {
    copyTree(pristine, dir); remove(join(dir, 'src')); copyTree(join(candidate, 'src'), join(dir, 'src'));
    const result = await run('./bench.sh', ['--stage', String(stage)], dir, timeout, env);
    let score: Score;
    try { score = parseExploreBenchOutput(result.stdout, { task: task.id, stage }); }
    catch (e) { throw new Error(`Stage ${stage} benchmark exited ${result.code}: ${String(e)} ${redactSecrets(result.stderr, secrets).slice(-600)}`); }
    if (result.code && score.passed_redline) throw new Error(`Benchmark reported success but exited ${result.code}`);
    return { score, code: result.code };
  } finally { remove(dir); }
}
function options(argv: string[]) {
  const { values: v } = parseArgs({ args: argv, options: {
    help: { type: 'boolean', short: 'h' }, 'no-record': { type: 'boolean' },
    task: { type: 'string' }, list: { type: 'boolean' }, 'dry-run-baseline': { type: 'boolean' }, rounds: { type: 'string' },
    'stage-shift-round': { type: 'string' }, 'start-stage': { type: 'string' }, arm: { type: 'string', default: 'both' }, route: { type: 'string' },
    out: { type: 'string' }, 'timeout-ms': { type: 'string' }, 'bench-timeout-ms': { type: 'string' }
  } });
  function integer(name: string, value: string | undefined, fallback: number, min: number, max: number) {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`--${name} must be an integer in ${min}..${max}`);
    return n;
  }
  const rounds = integer('rounds', v.rounds, 10, 1, 50);
  const shift = integer('stage-shift-round', v['stage-shift-round'], rounds === 1 ? 0 : Math.floor(rounds / 2) + 1, 0, rounds);
  const start = integer('start-stage', v['start-stage'], 1, 1, 2);
  if (!['both', 'control', 'treatment'].includes(v.arm!)) throw new Error('Invalid --arm');
  if (v.route !== undefined && !['deepseek', 'ollama', 'opencode-1', 'opencode-2'].includes(v.route)) throw new Error('Invalid --route');
  return { ...v, rounds, start, shift, timeout: integer('timeout-ms', v['timeout-ms'], 600000, 1, 2147483647), benchTimeout: integer('bench-timeout-ms', v['bench-timeout-ms'], 180000, 1, 2147483647) };
}
type Options = ReturnType<typeof options>;
async function runArm(benchmark: Benchmark, baselines: Baselines, arm: Arm, opt: Options, patches: string[], env: NodeJS.ProcessEnv, out: string) {
  const { task, pristine, secrets } = benchmark;
  const started = Date.now(), sandbox = mkdtempSync(join(tmpdir(), 'trial-'));
  const repo = join(sandbox, 'archive'), work = join(sandbox, 'workspace'), shadow = join(sandbox, 'shadow');
  const rounds: Round[] = [];
  try {
    copyTree(pristine, repo); await git(repo, 'init', '-b', 'main'); await git(repo, 'add', '-f', '.'); await git(repo, 'commit', '-m', 'baseline');
    let bestCommit = await git(repo, 'rev-parse', 'HEAD');
    const baselineCommit = bestCommit;
    let best = baselines[1];
    let stage2Incumbent: Score | null = null;
    for (let r = 1; r <= opt.rounds; r++) {
      const stage: Stage = opt.start === 2 || (opt.shift > 0 && r >= opt.shift) ? 2 : 1;
      if (stage === 2 && stage2Incumbent === null) {
        const baseline = baselines[2];
        if (!baseline) throw new Error('Missing pristine Stage 2 baseline');
        stage2Incumbent = (await verify(benchmark, repo, stage)).score;
        if (stage2Incumbent.direction !== baseline.direction) throw new Error('Stage 2 incumbent metric direction differs from baseline');
        best = stage2Incumbent.passed_redline ? stage2Incumbent : baseline;
      }
      const t = Date.now(), branch = `exp/round-${r}`, parent = bestCommit;
      await git(repo, 'switch', '-c', branch, parent);
      // Independent agent repository. Discard its index, hooks, refs, build cache and DSH session after every attempt.
      remove(work); copyTree(pristine, work); remove(join(work, 'src')); copyTree(join(repo, 'src'), join(work, 'src'));
      await git(work, 'init', '-b', 'main'); await git(work, 'add', '-f', '.'); await git(work, 'commit', '-m', 'incumbent'); await git(work, 'switch', '-c', branch);
      const home = join(sandbox, `home-${r}`); mkdirSync(home);
      const prompt = buildExploreRoundPrompt(task, arm, r, opt.rounds, stage, best, rounds);
      let agent: Execution = { code: 1, stdout: '', stderr: '' };
      let status: Status = 'failed', metric: number | null = null, delta: number | null = null, benchExit: number | null = null;
      let diagnostic = '';
      try {
        if (arm === 'treatment') {
          const backup = shadow + '.backup';
          if (!existsSync(shadow) && existsSync(backup)) renameSync(backup, shadow);
          if (existsSync(shadow)) copyTree(shadow, join(work, '.workbench'));
        }
        agent = await run('dsh', ['--profile', 'headless', ...patches.flatMap(p => ['--patch', p]), '--json', '-'], work, opt.timeout, { ...env, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }, prompt);
        if (agent.code) diagnostic = agent.stderr;
        // Restore the visible verifier too. Scoring never inherits other files from this checkout.
        for (const entry of task.immutablePaths) { const path = entry.replace(/\/$/, ''); remove(join(work, path)); copyTree(join(pristine, path), join(work, path)); }
        remove(join(repo, 'src')); copyTree(join(work, 'src'), join(repo, 'src'));
        const result = await verify(benchmark, repo, stage); benchExit = result.code;
        const score = result.score;
        if (score.direction !== best.direction) throw new Error('Metric direction changed within stage');
        metric = score.primary_metric;
        delta = metric !== null && best.primary_metric !== null ? metric - best.primary_metric : null;
        if (!agent.code) {
          if (!score.passed_redline) status = 'failed_redline';
          else {
            if (arm === 'treatment') persistShadow(join(work, '.workbench'), shadow);
            if (isBetterMetric(metric, best.primary_metric, best.direction)) { status = 'promoted'; best = score; }
            else status = 'discarded';
          }
        }
      } catch (err) { diagnostic += ' ' + String(err); }
      const events = redactSecrets(agent.stdout, secrets);
      writeFileSync(join(out, `${task.id}-${arm}-${r}.jsonl`), events, { mode: 0o600 });
      const a = analyzeTrajectory({ jsonlContent: events });
      await git(repo, 'add', '-A', '-f', '--', 'src'); await git(repo, 'commit', '--allow-empty', '-m', `${branch} ${status}`);
      const commit = await git(repo, 'rev-parse', 'HEAD'); await git(repo, 'switch', 'main');
      if (status === 'promoted') { await git(repo, 'merge', '--ff-only', branch); bestCommit = commit; }
      const short_summary = agent.code ? 'Agent execution failed' : ({ promoted: 'Improved incumbent', discarded: 'No strict improvement', failed_redline: 'Redline failed', failed: 'Verification failed' })[status];
      rounds.push({ round: r, stage, status, primary_metric: metric, delta_vs_best: delta, short_summary, diagnostic: redactSecrets(diagnostic, secrets).slice(-600), parent, commit,
        agentExit: agent.code, benchExit, durationMs: Date.now() - t, turns: a.turns, inputTokens: a.prefixCache.totalInputTokens, uncachedInputTokens: a.uncachedInputTokens,
        cacheHitRate: a.prefixCache.hitRate, outputTokens: a.outputTokens ?? null, reasoningTokens: a.reasoningTokens ?? null, toolPrecision: a.toolPrecision });
    }
    await git(repo, 'bundle', 'create', join(out, `${task.id}-${arm}.bundle`), '--branches');
    return { arm, baselineCommit, bestCommit, baselines, stage2Incumbent, rounds, summary: computeExploreArmSummary(baselines, rounds, Date.now() - started, stage2Incumbent) };
  } finally { remove(sandbox); }
}
async function main() {
  const opt = options(process.argv.slice(2));
  if (opt.help) {
    console.log(['Usage: run-explore --list | --task ID [options]',
      '  --dry-run-baseline                 Verify both pristine stages and exit',
      '  --rounds N                         Run 1 to 50 rounds (default 10)',
      '  --start-stage 1|2                  Select the initial stage (default 1)',
      '  --stage-shift-round N              Start Stage 2 at round N (0 disables the shift)',
      '  --arm both|control|treatment       Select arms (default both)',
      '  --route deepseek|ollama|opencode-1|opencode-2',
      '  --timeout-ms N                     Set the agent timeout',
      '  --bench-timeout-ms N               Set the verifier timeout',
      '  --out DIR                          Write run artifacts to DIR',
      '  --no-record                        Skip the eval history database',
      '  -h, --help                         Show this help'].join('\n'));
    return;
  }
  if (opt.list) { for (const t of EXPLORE_TASKS) console.log(`${t.id}\t${t.title}\t${t.hardware}`); return; }
  const task = EXPLORE_TASKS.find(t => t.id === opt.task);
  if (!task) throw new Error('Provide a supported --task (see --list)');
  const pristine = mkdtempSync(join(tmpdir(), 'base-'));
  try {
    copyTree(join(root, task.baseDir), pristine, omitBase);
    const benchmark: Benchmark = { task, pristine, timeout: opt.benchTimeout, env: strippedEnvironment(),
      secrets: providerKeyNames.map(name => process.env[name]).filter((value): value is string => !!value) };
    if (opt['dry-run-baseline']) {
      const scores = [];
      for (const stage of [1, 2] as const) {
        const { score } = await verify(benchmark, pristine, stage);
        if (!score.passed_redline) throw new Error(`Pristine Stage ${stage} failed its redline`);
        scores.push(score);
      }
      console.log(JSON.stringify({ task: task.id, stage1: scores[0], stage2: scores[1] })); return;
    }
    const out = resolve(opt.out ?? join(root, 'results', `explore-${task.id}-${Date.now()}`)); mkdirSync(out, { recursive: true });
    const keyPaths = defaultRouteKeyPaths(), selection = selectCostAwareRoute({ keyPaths, commitRotation: !opt.route });
    const route = (opt.route ?? selection.route) as RouteId, overlay = resolveRouteOverlayPath(route);
    const routeEnv = buildRouteEnvironment(route, selection.window, { keyPaths });
    const env = { ...benchmark.env, ...routeEnv };
    const injectedSecrets = Object.entries(routeEnv)
      .filter(([name]) => /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name))
      .map(([, value]) => value).filter((value): value is string => typeof value === 'string' && value.length > 0);
    benchmark.secrets = [...new Set([...benchmark.secrets, ...collectRouteSecrets({ keyPaths }), ...injectedSecrets])];
    const arms: Arm[] = opt.arm === 'both' ? ['control', 'treatment'] : [opt.arm as Arm];
    const wb = arms.includes('treatment') ? (await import('./run-ab.js')).resolveWorkbenchPatchPath({ evalsRoot: root }) : null;
    if (arms.includes('treatment') && !wb) throw new Error('Workbench patch not found');
    const stage1 = (await verify(benchmark, pristine, 1)).score;
    if (!stage1.passed_redline) throw new Error('Pristine Stage 1 failed its redline');
    const baselines: Baselines = { 1: stage1,
      2: opt.start === 2 || opt.shift > 0 ? (await verify(benchmark, pristine, 2)).score : null };
    const outcomes = [];
    for (const arm of arms) {
      const patches = [...(arm === 'treatment' && wb ? [wb] : []), ...(overlay ? [overlay] : [])];
      outcomes.push(await runArm(benchmark, baselines, arm, opt, patches, env, out));
    }
    const prefix = join(out, `${task.id}-explore-ab`);
    writeFileSync(prefix + '.json', JSON.stringify({ task: task.id, route, options: opt, arms: outcomes }, null, 2) + '\n');
    const md = [`# ${task.title}`, '', `Route: ${route}`, '', 'Improvement per million tokens sums within-stage speedup gains (speedup minus one) per million input and output tokens.'];
    for (const outcome of outcomes) {
      md.push('', `## ${outcome.arm}`, '', '| Metric | Value |', '|---|---:|', ...Object.entries(outcome.summary).map(([k, v]) => `| ${k} | ${v ?? '—'} |`), '', historyHeader, '---|---|---|---|---|---', ...outcome.rounds.map(historyRow));
    }
    writeFileSync(prefix + '.md', md.join('\n') + '\n');
    if (!opt['no-record']) {
      const { detectWorkbenchGitSha, recordEvalRun } = await import('./eval-store.js');
      const gitSha = detectWorkbenchGitSha(root);
      for (const { arm, summary, rounds } of outcomes) recordEvalRun({ gitSha, suite: 'explore', taskId: task.id, arm, route,
        passed: rounds.length > 0 && summary.failedRounds === 0, smokePassed: baselines[1].passed_redline,
        durationMs: summary.totalDurationMs, turns: rounds.reduce((s, r) => s + r.turns, 0),
        totalToolCalls: summary.totalToolCalls, wbToolCalls: summary.wbToolCalls, bashCalls: summary.bashCalls,
        bashSearchCalls: summary.bashSearchCalls, phaseScore: summary.phaseScore, reasoningTokens: summary.reasoningTokens,
        uncachedInputTokens: summary.totalUncachedInputTokens, outputTokens: summary.totalOutputTokens,
        cacheHitRate: summary.avgCacheHitRate, metrics: summary });
    }
    console.log(prefix + '.md');
  } finally { remove(pristine); }
}
const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
