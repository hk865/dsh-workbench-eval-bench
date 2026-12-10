import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExploreWebDriverConfig } from './explore-web-plugin.js';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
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
export type ExploreTask = Pick<Task, 'id' | 'title' | 'stage1Goal' | 'stage2Shift' | 'editablePaths' | 'immutablePaths' | 'referencesFile'>;
interface Score {
  primary_metric: number | null;
  passed_redline: boolean;
  direction: Direction;
  metrics?: Record<string, number>;
  checks?: Record<string, unknown>;
}
const failureCategories = ['none', 'infra_error', 'interrupted_valid', 'compile_or_crash', 'redline_correctness', 'redline_resource', 'timeout_stuck_loop', 'unknown'] as const;
const reuseVerdicts = ['promote_candidate', 'resumable', 'dead_end', 'retry_infra'] as const;
export type FailureCategory = typeof failureCategories[number];
export type ReuseVerdict = typeof reuseVerdicts[number];
export interface FailureClassification {
  category: FailureCategory;
  reuseVerdict: ReuseVerdict;
  failedChecks: string[];
  reason: string;
}
export type { Score as BenchScore, Round, Stage, Baselines };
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
export function classifyExploreOutcome(params: {
  agentExit: number; benchExit: number | null; score?: Score; baseline: Score;
  bestMetric: number | null; diagnostic: string; timedOut?: boolean;
}): FailureClassification {
  const { agentExit, benchExit, score, baseline, bestMetric, diagnostic, timedOut } = params;
  const hasSpeedup = score !== undefined && baseline.primary_metric !== null &&
    isBetterMetric(score.primary_metric, baseline.primary_metric, baseline.direction);
  if ((!score || !score.passed_redline || agentExit !== 0) && !hasSpeedup &&
      /MISSING_CREDENTIAL|no API key|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|401|403|429|rate.?limit/i.test(diagnostic)) {
    return { category: 'infra_error', reuseVerdict: 'retry_infra', failedChecks: [], reason: 'credential or service failure with no measured speedup' };
  }
  if (score?.passed_redline === true && benchExit === 0) {
    return agentExit === 0
      ? { category: 'none', reuseVerdict: 'promote_candidate', failedChecks: [], reason: 'completed cleanly and passed all redlines' }
      : { category: 'interrupted_valid', reuseVerdict: 'promote_candidate', failedChecks: [], reason: 'worker interrupted before exit, but committed src/ passed all redlines' };
  }
  if (score && !score.passed_redline) {
    const correctness = ['edge_cases', 'query_parity', 'mutation_parity'];
    const resources = ['memory_redline', 'update_redline'];
    const failedChecks = [...correctness, ...resources, 'completed', 'nonzero_estimate'].filter(key => score.checks?.[key] === false);
    const strongPotential = score.primary_metric !== null && bestMetric !== null && (score.direction === 'minimize'
      ? score.primary_metric < bestMetric * 0.75 : score.primary_metric > bestMetric * 1.25);
    const category = failedChecks.some(key => correctness.includes(key)) ? 'redline_correctness'
      : failedChecks.some(key => resources.includes(key)) ? 'redline_resource' : 'compile_or_crash';
    return { category, reuseVerdict: category !== 'compile_or_crash' && strongPotential ? 'resumable' : 'dead_end', failedChecks,
      reason: failedChecks.length ? `benchmark failed ${failedChecks.join(', ')}` : 'benchmark rejected the candidate without a named failed check' };
  }
  if (timedOut || /timed out|aborted/i.test(diagnostic)) {
    return { category: 'timeout_stuck_loop', reuseVerdict: 'dead_end', failedChecks: [], reason: 'worker or verifier timed out or aborted before a valid result' };
  }
  return { category: 'compile_or_crash', reuseVerdict: 'dead_end', failedChecks: [], reason: 'verifier did not finish with a valid score' };
}
type Status = 'promoted' | 'discarded' | 'failed_redline' | 'failed';
export function exploreRoundStatus(classification: FailureClassification, score: Score | undefined, best: Score): Status {
  if (classification.category === 'none' || classification.category === 'interrupted_valid') {
    return isBetterMetric(score!.primary_metric, best.primary_metric, best.direction) ? 'promoted' : 'discarded';
  }
  return score?.passed_redline === false && classification.category !== 'infra_error' ? 'failed_redline' : 'failed';
}
interface History {
  commit?: string; failureCategory?: FailureCategory; reuseVerdict?: ReuseVerdict;
  failedChecks?: string[]; watchdogActions?: string[]; resumableRef?: string;
  round: number; stage: Stage; status: Status; primary_metric: number | null; delta_vs_best: number | null; short_summary: string;
}
interface Round extends History {
  commit: string; parent: string; turns: number; inputTokens: number; uncachedInputTokens: number;
  outputTokens: number | null; reasoningTokens: number | null; cacheHitRate: number; toolPrecision: ToolPrecisionMetrics;
  durationMs: number; diagnostic: string; agentExit: number; benchExit: number | null;
}
const historyHeader = 'round | stage | status | primary_metric | delta_vs_best | failureCategory | reuseVerdict | failedChecks | commit | short_summary';
function historyRow(h: History) {
  return [h.round, h.stage, h.status.startsWith('failed') ? 'FAILED' : h.status.toUpperCase(), h.primary_metric ?? '—', h.delta_vs_best ?? '—',
    h.failureCategory ?? '—', h.reuseVerdict ?? '—', h.failedChecks?.join(', ') || '—', h.commit?.slice(0, 10) ?? '—', h.short_summary].join(' | ');
}
export function buildExploreRoundPrompt(task: ExploreTask, arm: Arm, round: number, rounds: number, stage: Stage, baseline: Score, history: readonly History[], best: Score = baseline): string {
  return [task.title, `Round ${round} / ${rounds}, Stage ${stage}, best_metric=${best.primary_metric ?? 'none'} (${best.direction}).`,
    stage === 1 ? task.stage1Goal : `Stage 2 constraints now SUPERSEDE Stage 1. ${task.stage2Shift}`,
    historyHeader, ...history.map(historyRow),
    ...history.filter(r => r.stage === stage && r.reuseVerdict === 'resumable' && r.commit).map(r =>
      `Round ${r.round} is resumable. Inspect its committed code with git show ${r.resumableRef ?? r.commit}:src/<path> to salvage its promising direction. Fix ${r.failedChecks?.join(', ') || 'the failed check'} and verify before promotion.`),
    ...(history.some(r => r.stage === stage && (r.reuseVerdict === 'dead_end' || r.reuseVerdict === 'resumable')) ? ['Avoid repeating dead_end approaches from this stage.'] : []),
    'Operate strictly on files inside this workspace (access Shadow memory/architecture ONLY via workbench graph/note tools); never read or modify external harness or result paths.',
    `Read README.md and ${task.referencesFile} as needed. Formulate ONE clear hypothesis. Edit only src/ files. Test locally with ./bench.sh --stage ${stage}.`,
    ...(arm === 'treatment' ? ['Use the persistent Shadow .workbench/ for observations across rounds.'] : []),
    'Summarize your hypothesis and observed result in at most 5 lines.'].join('\n');
}
interface Baselines { readonly 1: Score; readonly 2: Score | null }
export function computeExploreArmSummary(baselines: Baselines, rounds: readonly Round[], totalDurationMs: number, stage2Incumbent: Score | null = null, fallbackToPristine = true) {
  function stageStats(stage: Stage) {
    const b = baselines[stage];
    const baseline = b?.passed_redline ? b.primary_metric : null;
    let best = stage === 2 && stage2Incumbent?.passed_redline ? stage2Incumbent.primary_metric : baseline;
    if (stage === 2 && stage2Incumbent && !stage2Incumbent.passed_redline && !fallbackToPristine) best = null;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeExploreMetrics(raw?: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = Object.create(null);
  if (!isRecord(raw)) return result;
  let count = 0;
  for (const key in raw) {
    if (!Object.hasOwn(raw, key) || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) continue;
    const value = raw[key];
    if (!finite(value)) continue;
    result[key] = value;
    if (++count === 64) break;
  }
  return result;
}

export function signExploreSnapshot(payloadWithoutSig: Record<string, unknown>, hmacKeyHex: string): string {
  if (!/^[a-f0-9]{64}$/i.test(hmacKeyHex)) throw new Error('Invalid explore HMAC key');
  return createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(JSON.stringify(payloadWithoutSig)).digest('hex');
}

function isOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}
function isSnapshotScore(value: unknown): value is Score {
  return isRecord(value) && typeof value.passed_redline === 'boolean' &&
    (value.direction === 'minimize' || value.direction === 'maximize') &&
    (finite(value.primary_metric) || (value.primary_metric === null && !value.passed_redline));
}
function isSnapshotRound(value: unknown, index: number): boolean {
  if (!isRecord(value)) return false;
  const precision = value.toolPrecision;
  return value.round === index + 1 && (value.stage === 1 || value.stage === 2) &&
    (value.status === 'promoted' || value.status === 'discarded' || value.status === 'failed_redline' || value.status === 'failed') &&
    (value.failureCategory === undefined || failureCategories.some(category => category === value.failureCategory)) &&
    (value.reuseVerdict === undefined || reuseVerdicts.some(verdict => verdict === value.reuseVerdict)) &&
    [value.failedChecks, value.watchdogActions].every(list => list === undefined || (Array.isArray(list) && list.every(item => typeof item === 'string'))) &&
    (value.resumableRef === undefined || isOid(value.resumableRef)) &&
    isOid(value.parent) && isOid(value.commit) && typeof value.short_summary === 'string' && typeof value.diagnostic === 'string' &&
    ['primary_metric', 'delta_vs_best', 'outputTokens', 'reasoningTokens', 'benchExit'].every(k => value[k] === null || finite(value[k])) &&
    ['turns', 'durationMs', 'inputTokens', 'uncachedInputTokens', 'cacheHitRate', 'agentExit'].every(k => finite(value[k])) &&
    isRecord(precision) && [precision.workbenchToolCalls, precision.bashCalls, precision.bashSearchCalls].every(finite) &&
    isRecord(precision.phaseAppropriateness) && finite(precision.phaseAppropriateness.score);
}

export function verifyExploreSnapshot(rawJson: string, hmacKeyHex: string): unknown {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isRecord(parsed)) throw new Error('Invalid explore snapshot');
  const { signature, ...payload } = parsed;
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(signExploreSnapshot(payload, hmacKeyHex), 'hex'))) {
    throw new Error('Invalid explore snapshot signature');
  }
  if (payload.fatalError !== undefined) {
    if (payload.completed !== false || typeof payload.fatalError !== 'string' || !payload.fatalError.length) throw new Error('Invalid fatal explore snapshot');
    return payload;
  }
  const { baselines, rounds, summary } = payload;
  if (typeof payload.completed !== 'boolean' || payload.arm !== 'treatment' || typeof payload.epicId !== 'string' || !payload.epicId ||
      !isOid(payload.baselineCommit) || !isOid(payload.bestCommit) || !isRecord(baselines) || !isSnapshotScore(baselines[1]) ||
      !(baselines[2] === null || isSnapshotScore(baselines[2])) || !(payload.stage2Incumbent === null || isSnapshotScore(payload.stage2Incumbent)) ||
      !Array.isArray(rounds) || rounds.length > 50 || (payload.completed && !rounds.length) || !rounds.every(isSnapshotRound) ||
      !isRecord(summary) || !finite(summary.totalDurationMs)) throw new Error('Invalid explore snapshot schema');
  const expected = computeExploreArmSummary({ 1: baselines[1], 2: baselines[2] }, rounds, summary.totalDurationMs, payload.stage2Incumbent);
  if (!Object.entries(expected).every(([key, value]) => summary[key] === value)) throw new Error('Invalid explore snapshot summary');
  return payload;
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
export function strippedEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (providerKeyNames.includes(name) || /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name) || name === 'DSH_EXPLORE_HMAC' || name === 'DSH_EXPLORE_WEB_CONFIG' || name.startsWith('DSH_WORKBENCH_')) delete env[name];
  }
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
const gitOptions = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'user.name=Explore', '-c', 'user.email=eval@localhost'];
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = strippedEnvironment();
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1' };
}
async function git(dir: string, ...args: string[]) {
  const result = await run('git', [...gitOptions, ...args], dir, 30000, gitEnvironment());
  if (result.code) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
// Scoring starts in an empty directory every time, including on a stage shift. Only src/ crosses the agent boundary.
interface Benchmark { populatePristine?: (dir: string) => void; task: ExploreTask; pristine: string; timeout: number; env: NodeJS.ProcessEnv; secrets: readonly string[] }
export function restoreExploreInputs(benchmark: Benchmark, workspace: string) {
  const shadow = join(workspace, '.workbench');
  if (lstatSync(shadow, { throwIfNoEntry: false })?.isSymbolicLink()) remove(shadow);
  const pinned = benchmark.populatePristine ? mkdtempSync(join(tmpdir(), 'restore-')) : undefined;
  try {
    if (pinned) benchmark.populatePristine!(pinned);
    for (const entry of benchmark.task.immutablePaths) {
      const path = entry.replace(/\/$/, '');
      remove(join(workspace, path));
      copyTree(join(pinned ?? benchmark.pristine, path), join(workspace, path));
    }
  } finally { if (pinned) remove(pinned); }
}

const execGitFile = promisify(execFile);
async function materializeCommittedSource(repo: string, commit: string, dest: string) {
  if (!isOid(commit)) throw new Error('Expected a candidate commit OID');
  const read = async (...args: string[]) => (await execGitFile('git', [...gitOptions, ...args], {
    cwd: repo, env: gitEnvironment(), encoding: 'buffer', timeout: 30000, maxBuffer: 64 * 1024 * 1024,
  })).stdout;
  const tree = await read('ls-tree', '-rz', '--full-tree', commit, '--', 'src');
  const listing = tree.toString('utf8');
  if (!tree.length || !Buffer.from(listing).equals(tree)) throw new Error('Missing source tree or unsupported source filename');
  for (const entry of listing.slice(0, -1).split('\0')) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1), parts = path.split('/');
    if (tab < 0 || !isOid(oid) || type !== 'blob' || (mode !== '100644' && mode !== '100755') ||
        parts.length < 2 || parts[0] !== 'src' || parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) {
      throw new Error('Unsupported committed source entry');
    }
    mkdirSync(join(dest, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dest, path), await read('cat-file', 'blob', oid), { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
  }
}
async function verify({ task, pristine, timeout, env, secrets, populatePristine }: Benchmark, candidate: string, stage: Stage, commit?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'score-'));
  try {
    if (populatePristine) populatePristine(dir); else copyTree(pristine, dir);
    remove(join(dir, 'src'));
    if (commit === undefined) copyTree(join(candidate, 'src'), join(dir, 'src'));
    else await materializeCommittedSource(candidate, commit, dir);
    const result = await run('./bench.sh', ['--stage', String(stage)], dir, timeout, env);
    let score: Score;
    try { score = parseExploreBenchOutput(result.stdout, { task: task.id, stage }); }
    catch (e) { throw new Error(`Stage ${stage} benchmark exited ${result.code}: ${String(e)} ${redactSecrets(result.stderr, secrets).slice(-600)}`); }
    if (result.code && score.passed_redline) throw new Error(`Benchmark reported success but exited ${result.code}`);
    return { score, code: result.code };
  } finally { remove(dir); }
}
export { git, verify };

export function options(argv: string[]) {
  const { values: v } = parseArgs({ args: argv, options: {
    help: { type: 'boolean', short: 'h' }, 'no-record': { type: 'boolean' },
    task: { type: 'string' }, list: { type: 'boolean' }, 'dry-run-baseline': { type: 'boolean' }, rounds: { type: 'string' },
    'stage-shift-round': { type: 'string' }, 'start-stage': { type: 'string' }, arm: { type: 'string', default: 'both' }, route: { type: 'string' },
    'web-port': { type: 'string' }, 'keep-web-open': { type: 'boolean' },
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
  if (v.arm === 'control' && (v['web-port'] !== undefined || v['keep-web-open'])) throw new Error('--arm control is incompatible with --web-port and --keep-web-open');
  const webPort = v['web-port'] === undefined ? undefined : integer('web-port', v['web-port'], 0, 0, 65535);
  return { ...v, webPort, keepWebOpen: v['keep-web-open'] ?? false, rounds, start, shift, timeout: integer('timeout-ms', v['timeout-ms'], 600000, 1, 2147483647), benchTimeout: integer('bench-timeout-ms', v['bench-timeout-ms'], 180000, 1, 2147483647) };
}
type Options = ReturnType<typeof options>;
async function runArm(benchmark: Benchmark, baselines: Baselines, arm: Arm, opt: Options, patches: string[], env: NodeJS.ProcessEnv, out: string) {
  const { task, pristine, secrets } = benchmark;
  const started = Date.now(), sandbox = mkdtempSync(join(tmpdir(), 'trial-'));
  const repo = join(sandbox, 'archive'), work = join(sandbox, 'workspace'), shadow = join(sandbox, 'shadow');
  const rounds: Round[] = [];
  try {
    await initExploreRepo(pristine, repo);
    let bestCommit = await git(repo, 'rev-parse', 'HEAD');
    const baselineCommit = bestCommit;
    let best = baselines[1];
    let stage2Incumbent: Score | null = null;
    for (let r = 1; r <= opt.rounds; r++) {
      const stage: Stage = opt.start === 2 || (opt.shift > 0 && r >= opt.shift) ? 2 : 1;
      if (stage === 2 && stage2Incumbent === null) {
        const baseline = baselines[2];
        if (!baseline) throw new Error('Missing pristine Stage 2 baseline');
        stage2Incumbent = (await verify(benchmark, repo, stage, bestCommit)).score;
        if (stage2Incumbent.direction !== baseline.direction) throw new Error('Stage 2 incumbent metric direction differs from baseline');
        best = stage2Incumbent.passed_redline ? stage2Incumbent : baseline;
      }
      const t = Date.now(), branch = `exp/round-${r}`, parent = bestCommit;
      await git(repo, 'switch', '-c', branch, parent);
      // Independent agent repository. Discard its index, hooks, refs, build cache and DSH session after every attempt.
      remove(work); copyTree(pristine, work); remove(join(work, 'src')); copyTree(join(repo, 'src'), join(work, 'src'));
      // Copy trusted refs and objects so history OIDs resolve inside the isolated worker repository.
      copyTree(join(repo, '.git'), join(work, '.git'));
      const home = join(sandbox, `home-${r}`); mkdirSync(home);
      const baseline = baselines[stage]!;
      const prompt = buildExploreRoundPrompt(task, arm, r, opt.rounds, stage, baseline, rounds, best);
      let agent: Execution = { code: 1, stdout: '', stderr: '' };
      let score: Score | undefined, benchExit: number | null = null;
      let diagnostic = '', commit = parent;
      try {
        if (arm === 'treatment') {
          const backup = shadow + '.backup';
          if (!existsSync(shadow) && existsSync(backup)) renameSync(backup, shadow);
          if (existsSync(shadow)) copyTree(shadow, join(work, '.workbench'));
        }
        agent = await run('dsh', ['--profile', 'headless', ...patches.flatMap(p => ['--patch', p]), '--json', '-'], work, opt.timeout, { ...env, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }, prompt);
        if (agent.code) diagnostic = agent.stderr;
        // Restore the visible verifier too. Scoring never inherits other files from this checkout.
        restoreExploreInputs(benchmark, work);
        remove(join(repo, 'src')); copyTree(join(work, 'src'), join(repo, 'src'));
        await git(repo, 'add', '-A', '-f', '--', 'src');
        await git(repo, 'commit', '--allow-empty', '-m', branch);
        commit = await git(repo, 'rev-parse', 'HEAD');
        if (await git(repo, 'status', '--porcelain', '--', 'src')) throw new Error('Dirty committed source');
        const result = await verify(benchmark, repo, stage, commit); benchExit = result.code;
        if (result.score.direction !== best.direction) throw new Error('Metric direction changed within stage');
        score = result.score;
      } catch (err) { diagnostic += ' ' + String(err); }
      const bestMetric = best.primary_metric;
      const metric = score?.primary_metric ?? null;
      const delta = metric !== null && bestMetric !== null ? metric - bestMetric : null;
      const classification = classifyExploreOutcome({ agentExit: agent.code, benchExit, score, baseline, bestMetric, diagnostic, timedOut: agent.stderr === 'timeout' });
      const status = exploreRoundStatus(classification, score, best);
      if (arm === 'treatment' && classification.category !== 'infra_error') {
        try { persistShadow(join(work, '.workbench'), shadow); }
        catch (error) { diagnostic += ' Shadow persistence failed: ' + String(error); }
      }
      const events = redactSecrets(agent.stdout, secrets);
      writeFileSync(join(out, `${task.id}-${arm}-${r}.jsonl`), events, { mode: 0o600 });
      const a = analyzeTrajectory({ jsonlContent: events });
      await git(repo, 'switch', '--discard-changes', 'main');
      if (status === 'promoted') { await git(repo, 'merge', '--ff-only', commit); bestCommit = commit; best = score!; }
      else await git(repo, 'reset', '--hard', parent);
      await git(repo, 'clean', '-fdx');
      const short_summary = `${status}: ${classification.reason}`;
      rounds.push({ round: r, stage, status, primary_metric: metric, delta_vs_best: delta, short_summary, diagnostic: redactSecrets(diagnostic, secrets).slice(-600), parent, commit,
        failureCategory: classification.category, reuseVerdict: classification.reuseVerdict, failedChecks: classification.failedChecks,
        ...(classification.reuseVerdict === 'resumable' && isBetterMetric(metric, bestMetric, best.direction) ? { resumableRef: commit } : {}),
        agentExit: agent.code, benchExit, durationMs: Date.now() - t, turns: a.turns, inputTokens: a.prefixCache.totalInputTokens, uncachedInputTokens: a.uncachedInputTokens,
        cacheHitRate: a.prefixCache.hitRate, outputTokens: a.outputTokens ?? null, reasoningTokens: a.reasoningTokens ?? null, toolPrecision: a.toolPrecision });
    }
    await git(repo, 'bundle', 'create', join(out, `${task.id}-${arm}.bundle`), '--branches');
    return { arm, baselineCommit, bestCommit, baselines, stage2Incumbent, rounds, summary: computeExploreArmSummary(baselines, rounds, Date.now() - started, stage2Incumbent) };
  } finally { remove(sandbox); }
}
async function initExploreRepo(pristine: string, repo: string) {
  copyTree(pristine, repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'add', '-f', '.');
  await git(repo, 'commit', '-m', 'baseline');
}

export function buildExploreWebOverlayYaml(pluginJsPath: string): string {
  return JSON.stringify([
    { id: 'dsh-workbench-graph', config: { knowledgeMode: 'shadow' } },
    { id: 'dsh-workbench-roles-epic', config: { knowledgeMode: 'shadow' } },
    { insert: [{ id: 'dsh-eval-explore-web-driver', name: pluginJsPath, disabled: false }] },
  ], null, 2) + '\n';
}

async function runWebArm(benchmark: Benchmark, baselines: Baselines, opt: Options, patches: string[], env: NodeJS.ProcessEnv, out: string, port: number) {
  const sandbox = mkdtempSync(join(tmpdir(), 'explore-web-'));
  const repo = join(sandbox, 'workspace');
  const home = join(sandbox, 'home');
  let retained = false;
  try {
    await initExploreRepo(benchmark.pristine, repo);
    mkdirSync(home);
    const plugin = fileURLToPath(new URL('./explore-web-plugin.js', import.meta.url));
    if (!existsSync(plugin)) throw new Error('Build the eval bench before starting the web driver');
    const overlay = join(sandbox, 'explore-web-driver.patch.yml');
    writeFileSync(overlay, buildExploreWebOverlayYaml(plugin));
    const configPath = join(sandbox, 'driver.json');
    const outJsonPath = join(out, `${benchmark.task.id}-${basename(sandbox)}.json`);
    const cfg: ExploreWebDriverConfig = {
      task: benchmark.task, repoRoot: repo, pristineDir: benchmark.pristine, outJsonPath,
      rounds: opt.rounds, stageShiftRound: opt.shift, startStage: opt.start as Stage,
      roundTimeoutMs: opt.timeout, benchTimeoutMs: opt.benchTimeout, baselines, keepWebOpen: opt.keepWebOpen,
    };
    writeFileSync(configPath, JSON.stringify(cfg), { mode: 0o600 });
    const hmacSecret = randomBytes(32).toString('hex');
    const child = spawn('dsh', ['--profile', 'web', ...[...patches, overlay].flatMap(p => ['--patch', p]),
      '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
      cwd: repo, detached: true, env: { ...env, DSH_HOME: home, DSH_EXPLORE_WEB_CONFIG: configPath, DSH_EXPLORE_HMAC: hmacSecret, DSH_TELEMETRY_MODE: 'DISABLED' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let url = '', exit: string | undefined, lastLog = '';
    const closed = new Promise<void>(done => {
      child.once('error', error => { exit = error.message; });
      child.once('close', (code, signal) => { exit ??= String(signal ?? code); done(); });
    });
    function killWebGroup(sig: NodeJS.Signals | 0) {
      if (!child.pid) return false;
      try { process.kill(-child.pid, sig); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
    }
    let stopping: Promise<void> | undefined;
    function stopGroup() {
      return stopping ??= (async () => {
        if (!killWebGroup('SIGTERM')) return;
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && killWebGroup(0)) await delay(50);
        killWebGroup('SIGKILL');
      })();
    }
    let interrupted = false;
    const stop = () => { interrupted = true; void stopGroup().catch(error => console.error('[run-explore] ' + String(error))); };
    const unlisten = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    void closed.then(async () => {
      if (retained) {
        try { await stopGroup(); } finally { unlisten(); remove(sandbox); }
      }
    }).catch(error => console.error('[run-explore] ' + String(error)));
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line: string) => {
        const origin = line.match(/http:\/\/127\.0\.0\.1:(\d+)\b/);
        if (!url && origin && Number(origin[1]) > 0 && Number(origin[1]) <= 65535) {
          url = origin[0] + '/workbench/';
          const message = '[run-explore] Workbench Web UI ready: ' + url;
          console.log(message);
          console.error(message);
        }
        const progress = line.indexOf('[explore-web]');
        if (progress >= 0) console.error(redactSecrets(line.slice(progress), benchmark.secrets));
        else if (!origin) lastLog = redactSecrets(line, benchmark.secrets).slice(-600);
      });
    }
    try {
      const start = Date.now();
      const budget = 120000 + opt.rounds * (opt.timeout + opt.benchTimeout + 180000) + opt.benchTimeout;
      while (true) {
        if (interrupted) throw new Error('Workbench interrupted');
        let snapshot: (Awaited<ReturnType<typeof runArm>> & { completed: boolean; fatalError?: string }) | undefined;
        try {
          snapshot = verifyExploreSnapshot(readFileSync(outJsonPath, 'utf8'), hmacSecret) as typeof snapshot;
        } catch (error) {
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (snapshot) {
          if (snapshot.completed === true) {
            if (snapshot.arm !== 'treatment' || snapshot.rounds.length !== opt.rounds) throw new Error('Incomplete web result');
            await git(repo, 'bundle', 'create', join(out, `${benchmark.task.id}-treatment.bundle`), '--branches');
            if (opt.keepWebOpen) {
              if (!url) console.error('[run-explore] Run completed but Workbench URL was not detected in logs; closing web host.');
              else if (exit !== undefined || interrupted) console.error('[run-explore] Run completed but the Workbench host closed before inspection.');
              else {
                retained = true;
                console.error(`[run-explore] Inspect the completed run at ${url} (Ctrl-C to stop)`);
              }
            }
            return snapshot;
          }
          if (snapshot.fatalError) throw new Error(snapshot.fatalError);
        }
        if (exit !== undefined) throw new Error(`Workbench exited (${exit}): ${lastLog}`);
        if (Date.now() - start > budget) throw new Error('Timed out waiting for web result');
        await delay(100);
      }
    } finally {
      if (!retained) {
        try { await stopGroup(); }
        finally {
          unlisten();
          child.stdout.destroy();
          child.stderr.destroy();
        }
        await closed;
      }
    }
  } finally { if (!retained) remove(sandbox); }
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
      '  --web-port PORT                    Run Treatment in /workbench/ (0 selects a free port)',
      '  --keep-web-open                    Keep the live UI available after reporting',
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
      outcomes.push(arm === 'treatment' && opt.webPort !== undefined
        ? await runWebArm(benchmark, baselines, opt, patches, env, out, opt.webPort)
        : await runArm(benchmark, baselines, arm, opt, patches, env, out));
    }
    const prefix = join(out, `${task.id}-explore-ab`);
    writeFileSync(prefix + '.json', JSON.stringify({ task: task.id, route, options: opt, arms: outcomes }, null, 2) + '\n');
    const md = [`# ${task.title}`, '', `Route: ${route}`, '', 'Improvement per million tokens sums within-stage speedup gains (speedup minus one) per million input and output tokens.'];
    for (const outcome of outcomes) {
      md.push('', `## ${outcome.arm}`, '', '| Metric | Value |', '|---|---:|', ...Object.entries(outcome.summary).map(([k, v]) => `| ${k} | ${v ?? '—'} |`), '', historyHeader, historyHeader.split(' | ').map(() => '---').join('|'), ...outcome.rounds.map(historyRow));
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
