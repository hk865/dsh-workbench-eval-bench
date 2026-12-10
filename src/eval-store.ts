import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveEvalsRoot } from '../scripts/fetch-repos.js';

export type EvalSuiteKind = 'ab' | 'multistage' | 'multiagent' | 'l1' | 'explore';

export interface EvalRunRecord {
  gitSha: string;
  suite: EvalSuiteKind;
  taskId: string;
  arm: string;
  trial?: number;
  ablation?: string;
  route?: string;
  passed: boolean;
  smokePassed: boolean;
  durationMs: number;
  turns?: number;
  totalToolCalls?: number;
  wbToolCalls?: number;
  bashCalls?: number;
  bashSearchCalls?: number;
  wastedCallRate?: number;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  uncachedInputTokens?: number;
  cacheHitRate?: number;
  diffBytes?: number;
  oldContractResurrected?: boolean | null;
  phaseScore?: number;
  metrics?: Record<string, unknown>;
}

export interface StoredEvalRunRow {
  id: number;
  recorded_at: string;
  git_sha: string;
  suite: EvalSuiteKind;
  task_id: string;
  arm: string;
  trial: number;
  ablation: string;
  route: string;
  passed: number;
  smoke_passed: number;
  duration_ms: number;
  turns: number;
  total_tool_calls: number;
  wb_tool_calls: number;
  bash_calls: number;
  bash_search_calls: number;
  wasted_call_rate: number;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  uncached_input_tokens: number;
  cache_hit_rate: number;
  diff_bytes: number;
  old_contract_resurrected: number | null;
  phase_score: number;
  metrics_json: string;
}

export interface BootstrapCI {
  mean: number;
  ciLow: number;
  ciHigh: number;
  n: number;
}

const EVAL_HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS eval_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at TEXT NOT NULL,
  git_sha TEXT NOT NULL,
  suite TEXT NOT NULL,
  task_id TEXT NOT NULL,
  arm TEXT NOT NULL,
  trial INTEGER NOT NULL DEFAULT 1,
  ablation TEXT NOT NULL DEFAULT 'none',
  route TEXT NOT NULL DEFAULT '',
  passed INTEGER NOT NULL,
  smoke_passed INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  total_tool_calls INTEGER NOT NULL DEFAULT 0,
  wb_tool_calls INTEGER NOT NULL DEFAULT 0,
  bash_calls INTEGER NOT NULL DEFAULT 0,
  bash_search_calls INTEGER NOT NULL DEFAULT 0,
  wasted_call_rate REAL NOT NULL DEFAULT 0,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_hit_rate REAL NOT NULL DEFAULT 0,
  diff_bytes INTEGER NOT NULL DEFAULT 0,
  old_contract_resurrected INTEGER,
  phase_score REAL NOT NULL DEFAULT 0,
  metrics_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS eval_runs_sha_suite_task
  ON eval_runs (git_sha, suite, task_id, arm);
`;

export function defaultEvalHistoryPath(evalsRoot = resolveEvalsRoot()): string {
  return join(evalsRoot, 'results', 'eval-history.sqlite');
}

export function detectWorkbenchGitSha(evalsRoot = resolveEvalsRoot()): string {
  const candidates = [join(evalsRoot, '..', 'dsh-workbench'), join(evalsRoot, '..')];
  for (const dir of candidates) {
    try {
      const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (sha) return sha;
    } catch {
      // try next
    }
  }
  return 'unknown';
}

export function openEvalHistoryDb(dbPath = defaultEvalHistoryPath()): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(EVAL_HISTORY_DDL);
  return db;
}

export function recordEvalRun(record: EvalRunRecord, dbPath = defaultEvalHistoryPath()): number {
  const db = openEvalHistoryDb(dbPath);
  try {
    const res = db
      .prepare(
        `INSERT INTO eval_runs (
          recorded_at, git_sha, suite, task_id, arm, trial, ablation, route,
          passed, smoke_passed, duration_ms, turns, total_tool_calls, wb_tool_calls,
          bash_calls, bash_search_calls, wasted_call_rate, output_tokens, reasoning_tokens,
          uncached_input_tokens, cache_hit_rate, diff_bytes, old_contract_resurrected,
          phase_score, metrics_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        record.gitSha,
        record.suite,
        record.taskId,
        record.arm,
        record.trial ?? 1,
        record.ablation ?? 'none',
        record.route ?? '',
        record.passed ? 1 : 0,
        record.smokePassed ? 1 : 0,
        Math.round(record.durationMs),
        record.turns ?? 0,
        record.totalToolCalls ?? 0,
        record.wbToolCalls ?? 0,
        record.bashCalls ?? 0,
        record.bashSearchCalls ?? 0,
        record.wastedCallRate ?? 0,
        record.outputTokens ?? null,
        record.reasoningTokens ?? null,
        record.uncachedInputTokens ?? 0,
        record.cacheHitRate ?? 0,
        record.diffBytes ?? 0,
        record.oldContractResurrected === undefined || record.oldContractResurrected === null
          ? null
          : record.oldContractResurrected
            ? 1
            : 0,
        record.phaseScore ?? 0,
        JSON.stringify(record.metrics ?? {}),
      );
    return Number(res.lastInsertRowid ?? 0);
  } finally {
    db.close();
  }
}

export function queryEvalRuns(
  filter: { gitSha?: string; suite?: EvalSuiteKind; taskId?: string; arm?: string } = {},
  dbPath = defaultEvalHistoryPath(),
): StoredEvalRunRow[] {
  const db = openEvalHistoryDb(dbPath);
  try {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.gitSha) {
      where.push('git_sha = ?');
      params.push(filter.gitSha);
    }
    if (filter.suite) {
      where.push('suite = ?');
      params.push(filter.suite);
    }
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.arm) {
      where.push('arm = ?');
      params.push(filter.arm);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return db
      .prepare(`SELECT * FROM eval_runs ${whereSql} ORDER BY id ASC`)
      .all(...params) as unknown as StoredEvalRunRow[];
  } finally {
    db.close();
  }
}

/** Exact unbiased pass@k estimator (Chen et al., Codex): 1 - C(n-c, k) / C(n, k). */
export function computePassAtK(outcomes: readonly boolean[], k: number): number {
  const n = outcomes.length;
  if (!Number.isInteger(k) || k < 0) return 0;
  if (k === 0) return 1;
  if (n === 0) return 0;
  const c = outcomes.filter(Boolean).length;
  const kk = Math.min(k, n);
  if (n - c < kk) return 1;
  let probFail = 1;
  for (let i = 0; i < kk; i += 1) {
    probFail *= (n - c - i) / (n - i);
  }
  return 1 - probFail;
}

/** Empirical pass^k reliability (tau-bench): probability of passing all k consecutive trials. */
export function computePassPowK(outcomes: readonly boolean[], k: number): number {
  if (!Number.isInteger(k) || k < 0) return 0;
  if (k === 0) return 1;
  if (outcomes.length === 0) return 0;
  const p = outcomes.filter(Boolean).length / outcomes.length;
  return Math.pow(p, k);
}

/** Deterministic paired bootstrap 95% CI (Mulberry32 PRNG) for reproducible delta evaluation. */
export function pairedBootstrapCI(
  deltas: readonly number[],
  iterations = 2000,
  seed = 42,
): BootstrapCI {
  const n = deltas.length;
  if (n === 0) return { mean: 0, ciLow: 0, ciHigh: 0, n: 0 };
  const mean = deltas.reduce((s, v) => s + v, 0) / n;
  if (n === 1) return { mean, ciLow: mean, ciHigh: mean, n: 1 };

  let state = seed >>> 0;
  const rand = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const sampleCount = Number.isInteger(iterations) && iterations > 0 ? iterations : 2000;
  const samples: number[] = [];
  for (let b = 0; b < sampleCount; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += deltas[Math.floor(rand() * n)]!;
    }
    samples.push(sum / n);
  }
  samples.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.floor(0.025 * samples.length));
  const hiIdx = Math.min(samples.length - 1, Math.floor(0.975 * samples.length));
  return { mean, ciLow: samples[loIdx]!, ciHigh: samples[hiIdx]!, n };
}

export interface ArmAggregateSummary {
  count: number;
  passRate: number;
  avgDurationMs: number;
  avgTotalTools: number;
  avgWbTools: number;
  avgBashSearch: number;
  avgOutputTokens: number;
  avgUncachedInput: number;
  avgCacheHitRate: number;
  avgPhaseScore: number;
}

export function aggregateRows(rows: readonly StoredEvalRunRow[]): ArmAggregateSummary {
  const n = rows.length;
  if (n === 0) {
    return {
      count: 0,
      passRate: 0,
      avgDurationMs: 0,
      avgTotalTools: 0,
      avgWbTools: 0,
      avgBashSearch: 0,
      avgOutputTokens: 0,
      avgUncachedInput: 0,
      avgCacheHitRate: 0,
      avgPhaseScore: 0,
    };
  }
  const avg = (fn: (r: StoredEvalRunRow) => number): number =>
    rows.reduce((s, r) => s + fn(r), 0) / n;
  const outRows = rows.filter(r => r.output_tokens !== null);
  const avgOutputTokens = outRows.length > 0
    ? outRows.reduce((s, r) => s + Number(r.output_tokens ?? 0), 0) / outRows.length
    : 0;
  return {
    count: n,
    passRate: avg(r => r.passed),
    avgDurationMs: avg(r => r.duration_ms),
    avgTotalTools: avg(r => r.total_tool_calls),
    avgWbTools: avg(r => r.wb_tool_calls),
    avgBashSearch: avg(r => r.bash_search_calls),
    avgOutputTokens,
    avgUncachedInput: avg(r => r.uncached_input_tokens),
    avgCacheHitRate: avg(r => r.cache_hit_rate),
    avgPhaseScore: avg(r => r.phase_score),
  };
}
