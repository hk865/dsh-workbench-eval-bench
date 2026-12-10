import { fileURLToPath } from 'node:url';
import {
  aggregateRows,
  defaultEvalHistoryPath,
  pairedBootstrapCI,
  queryEvalRuns,
  type EvalSuiteKind,
} from './eval-store.js';

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmt(v: number, digits = 1): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '0';
}

export function renderEvalSummaryMarkdown(
  filter: { gitSha?: string; suite?: EvalSuiteKind } = {},
  dbPath = defaultEvalHistoryPath(),
): string {
  const rows = queryEvalRuns(filter, dbPath);
  if (rows.length === 0) {
    return '# Eval History Summary\n\nNo recorded runs matched the filter.\n';
  }
  const byGroup = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.git_sha} | ${r.suite} | ${r.arm} (${r.ablation})`;
    const list = byGroup.get(key) ?? [];
    list.push(r);
    byGroup.set(key, list);
  }
  const lines = [
    '# Eval History Summary',
    '',
    '| SHA / Suite / Arm | N | Pass Rate | Avg Tools | WB Tools | Bash Search | Avg Output Tok | Uncached In | Cache Hit | Phase Score | Avg Duration (s) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [key, list] of byGroup) {
    const agg = aggregateRows(list);
    lines.push(
      `| ${key} | ${agg.count} | ${pct(agg.passRate)} | ${fmt(agg.avgTotalTools)} | ${fmt(agg.avgWbTools)} | ${fmt(agg.avgBashSearch)} | ${Math.round(agg.avgOutputTokens)} | ${Math.round(agg.avgUncachedInput)} | ${pct(agg.avgCacheHitRate)} | ${pct(agg.avgPhaseScore)} | ${fmt(agg.avgDurationMs / 1000)} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function renderCommitComparisonMarkdown(
  shaA: string,
  shaB: string,
  suite: EvalSuiteKind = 'ab',
  arm = 'treatment',
  dbPath = defaultEvalHistoryPath(),
): string {
  const rowsA = queryEvalRuns({ gitSha: shaA, suite, arm }, dbPath);
  const rowsB = queryEvalRuns({ gitSha: shaB, suite, arm }, dbPath);
  const mapA = new Map<string, typeof rowsA[number]>();
  for (const r of rowsA) mapA.set(`${r.task_id}#${r.trial}`, r);
  const pairs: Array<{ key: string; a: typeof rowsA[number]; b: typeof rowsB[number] }> = [];
  for (const b of rowsB) {
    const k = `${b.task_id}#${b.trial}`;
    const a = mapA.get(k);
    if (a) pairs.push({ key: k, a, b });
  }
  if (pairs.length === 0) {
    return `# Commit Comparison (${shaA} -> ${shaB})\n\nNo matched (${suite}/${arm}) task pairs found.\n`;
  }

  const deltaTools = pairedBootstrapCI(pairs.map(p => p.b.total_tool_calls - p.a.total_tool_calls));
  const deltaWb = pairedBootstrapCI(pairs.map(p => p.b.wb_tool_calls - p.a.wb_tool_calls));
  const deltaBashSearch = pairedBootstrapCI(pairs.map(p => p.b.bash_search_calls - p.a.bash_search_calls));
  const deltaOut = pairedBootstrapCI(
    pairs.map(p => Number(p.b.output_tokens ?? 0) - Number(p.a.output_tokens ?? 0)),
  );
  const deltaUncached = pairedBootstrapCI(pairs.map(p => p.b.uncached_input_tokens - p.a.uncached_input_tokens));
  const deltaPhase = pairedBootstrapCI(pairs.map(p => p.b.phase_score - p.a.phase_score));

  const lines = [
    `# Commit Comparison: \`${shaA}\` -> \`${shaB}\` (${suite} / ${arm}, n=${pairs.length})`,
    '',
    '| Metric (B - A) | Mean Delta | 95% Bootstrap CI |',
    '|---|---:|---:|',
    `| Total Tool Calls | ${fmt(deltaTools.mean)} | [${fmt(deltaTools.ciLow)}, ${fmt(deltaTools.ciHigh)}] |`,
    `| Workbench Tool Calls | ${fmt(deltaWb.mean)} | [${fmt(deltaWb.ciLow)}, ${fmt(deltaWb.ciHigh)}] |`,
    `| Exploratory Bash Search Calls | ${fmt(deltaBashSearch.mean)} | [${fmt(deltaBashSearch.ciLow)}, ${fmt(deltaBashSearch.ciHigh)}] |`,
    `| Output Tokens | ${Math.round(deltaOut.mean)} | [${Math.round(deltaOut.ciLow)}, ${Math.round(deltaOut.ciHigh)}] |`,
    `| Uncached Input Tokens | ${Math.round(deltaUncached.mean)} | [${Math.round(deltaUncached.ciLow)}, ${Math.round(deltaUncached.ciHigh)}] |`,
    `| Phase Appropriateness Score | ${pct(deltaPhase.mean)} | [${pct(deltaPhase.ciLow)}, ${pct(deltaPhase.ciHigh)}] |`,
    '',
  ];
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'summary';
  let dbPath = defaultEvalHistoryPath();
  let sha: string | undefined;
  let suite: EvalSuiteKind | undefined;
  let arm = 'treatment';

  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--db' && args[i + 1]) dbPath = args[++i]!;
    else if (a === '--sha' && args[i + 1]) sha = args[++i]!;
    else if (a === '--suite' && args[i + 1]) suite = args[++i] as EvalSuiteKind;
    else if (a === '--arm' && args[i + 1]) arm = args[++i]!;
  }

  if (cmd === 'compare') {
    const shaA = args[1];
    const shaB = args[2];
    if (!shaA || !shaB) {
      console.error('Usage: eval-cli compare <shaA> <shaB> [--suite ab|multistage] [--arm treatment|control]');
      process.exit(1);
    }
    console.log(renderCommitComparisonMarkdown(shaA, shaB, suite ?? 'ab', arm, dbPath));
    return;
  }

  console.log(renderEvalSummaryMarkdown({ ...(sha ? { gitSha: sha } : {}), ...(suite ? { suite } : {}) }, dbPath));
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
