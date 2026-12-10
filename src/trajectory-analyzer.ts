import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { TrajectoryReport } from './types.js';

const SIXTEEN_KIB = 16 * 1024;
const TOOL_BUDGET_LIMIT = 15;

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'patch',
  'edit_file',
  'write_file',
  'delete_file',
  'move_file',
  'apply_patch',
  'multi_edit',
  'edittext',
  'writetext',
  'patchtext',
  'file_change',
]);

const WORKBENCH_TOOL_SET = new Set([
  'code_symbols',
  'workspace_diff',
  'graph_look',
  'graph_find',
  'note_record',
  'graph_lint',
  'graph_maintain',
  'epic_plan',
]);

const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh', 'shell', 'command_execution']);

const BASH_SEARCH_PATTERN = /(?:^|[;&|]\s*)(?:grep|egrep|fgrep|rg|ag|find|fd|sed\s+-n|awk|head|tail|cat|nl|ls|tree|git\s+(?:diff|status|log|grep|show))\b/i;

function extractShellCommand(rawArgs: unknown): string {
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      return String(parsed['command'] ?? parsed['cmd'] ?? parsed['script'] ?? rawArgs);
    } catch {
      return rawArgs;
    }
  }
  if (rawArgs && typeof rawArgs === 'object') {
    const rec = rawArgs as Record<string, unknown>;
    return String(rec['command'] ?? rec['cmd'] ?? rec['script'] ?? '');
  }
  return '';
}

function isExploratoryBashCommand(name: string, rawArgs: unknown): boolean {
  if (!SHELL_TOOL_NAMES.has(name.trim().toLowerCase())) return false;
  const cmd = extractShellCommand(rawArgs).trim();
  if (!cmd) return false;
  // Don't penalize actual build/test/verify commands even if piped to tail/head
  if (/\b(?:pnpm|npm|bun|yarn|pytest|vitest|cargo|cmake|make|ctest|g\+\+|clang\+\+|gcc|tsc|node\s+-e|python3?\s+-m)\b/i.test(cmd)) {
    return false;
  }
  return BASH_SEARCH_PATTERN.test(cmd);
}

export interface AnalyzeTrajectoryInput {
  /** Raw JSONL lines or file content from DSH `session.v4.jsonl` and/or Codex `--json` output. */
  jsonlContent?: string;
  /** Path to a DSH `session.v4.jsonl` or Codex `--json` log file. */
  jsonlPath?: string;
  /** Optional SQLite DB path or open `node:sqlite` `DatabaseSync` containing `workbench_*` tables. */
  sqliteDb?: string | DatabaseSync;
}

interface ParsedToolCall {
  callId: string;
  name: string;
  argsKey: string;
  turnKey: string;
  isEdit: boolean;
  isShell: boolean;
  isBashSearch: boolean;
}

interface ParsedToolResult {
  callId?: string;
  isError: boolean;
  outputBytes: number;
}

function stableArgsKey(rawArgs: unknown): string {
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      return JSON.stringify(sortJson(parsed));
    } catch {
      return rawArgs.trim();
    }
  }
  if (rawArgs !== undefined) {
    return JSON.stringify(sortJson(rawArgs));
  }
  return '';
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortJson((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function isEditToolName(name: string): boolean {
  return EDIT_TOOL_NAMES.has(name.trim().toLowerCase());
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function tokenCount(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function extractTextBytes(content: unknown): number {
  if (typeof content === 'string') {
    return Buffer.byteLength(content, 'utf8');
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (block && typeof block === 'object') {
        const rec = block as Record<string, unknown>;
        if (typeof rec['text'] === 'string') {
          total += Buffer.byteLength(rec['text'], 'utf8');
        } else {
          total += Buffer.byteLength(JSON.stringify(block), 'utf8');
        }
      } else if (typeof block === 'string') {
        total += Buffer.byteLength(block, 'utf8');
      }
    }
    return total;
  }
  if (content && typeof content === 'object') {
    return Buffer.byteLength(JSON.stringify(content), 'utf8');
  }
  return 0;
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return row?.name === name;
}

function readSqliteMetrics(sqliteDb?: string | DatabaseSync): {
  gate: TrajectoryReport['gate'];
  architecture: TrajectoryReport['architecture'];
} {
  const emptyGate: TrajectoryReport['gate'] = {
    attempts: 0,
    firstPass: false,
    healedWithinLimit: false,
    escalated: false,
    k3UnknownCount: 0,
  };
  const emptyArch: TrajectoryReport['architecture'] = {
    snapshotsCount: 0,
    latestFindingsTotal: 0,
    undeclaredCount: 0,
    cycleCount: 0,
    noteCount: 0,
    staleNoteCount: 0,
  };

  if (!sqliteDb) {
    return { gate: emptyGate, architecture: emptyArch };
  }

  const owned = typeof sqliteDb === 'string';
  const db = owned ? new DatabaseSync(sqliteDb, { readOnly: true }) : sqliteDb;

  try {
    const gate = { ...emptyGate };
    if (tableExists(db, 'workbench_gate_runs')) {
      const rows = db
        .prepare('SELECT attempt, verdict, k3_effects FROM workbench_gate_runs ORDER BY attempt ASC, created_at ASC')
        .all() as Array<{ attempt: number; verdict: string; k3_effects: string }>;
      gate.attempts = rows.length;
      if (rows.length > 0) {
        gate.firstPass = rows[0]?.verdict === 'pass';
        gate.escalated = rows.some((r) => r.verdict === 'escalated');
        const last = rows[rows.length - 1];
        gate.healedWithinLimit = rows.length > 1 && !gate.firstPass && !gate.escalated && last?.verdict === 'pass';
        gate.k3UnknownCount = rows.filter((r) => r.k3_effects === 'unknown').length;
      }
    }

    const architecture = { ...emptyArch };
    if (tableExists(db, 'workbench_arch_snapshots')) {
      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM workbench_arch_snapshots').get() as { cnt?: number } | undefined;
      architecture.snapshotsCount = Number(countRow?.cnt ?? 0);

      const latest = (db
        .prepare(
          "SELECT summary_json FROM workbench_arch_snapshots WHERE kind = 'formal_diff' ORDER BY created_at DESC LIMIT 1",
        )
        .get() ??
        db.prepare('SELECT summary_json FROM workbench_arch_snapshots ORDER BY created_at DESC LIMIT 1').get()) as
        | { summary_json?: string }
        | undefined;

      if (latest?.summary_json) {
        try {
          const parsed = JSON.parse(latest.summary_json) as {
            total?: number;
            byKind?: Record<string, number>;
          };
          architecture.latestFindingsTotal = Number(parsed.total ?? 0);
          const byKind = parsed.byKind ?? {};
          architecture.undeclaredCount = Number(byKind['import_undeclared'] ?? byKind['undeclared'] ?? 0);
          architecture.cycleCount = Number(byKind['cycle'] ?? 0);
        } catch {
          // Ignore malformed summary_json
        }
      }
    }

    if (tableExists(db, 'workbench_knowledge_files')) {
      const noteRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM workbench_knowledge_files WHERE kind = 'note'")
        .get() as { cnt?: number } | undefined;
      const staleRow = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM workbench_knowledge_files WHERE kind = 'note' AND verify_state = 'needs_verification'",
        )
        .get() as { cnt?: number } | undefined;
      architecture.noteCount = Number(noteRow?.cnt ?? 0);
      architecture.staleNoteCount = Number(staleRow?.cnt ?? 0);
    }

    return { gate, architecture };
  } finally {
    if (owned) {
      db.close();
    }
  }
}

export function analyzeTrajectory(input: AnalyzeTrajectoryInput): TrajectoryReport {
  const rawContent = input.jsonlContent ?? (input.jsonlPath ? readFileSync(input.jsonlPath, 'utf8') : '');
  const lines = rawContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let sawDsh = false;
  let sawCodex = false;

  const toolCalls: ParsedToolCall[] = [];
  const toolResults: ParsedToolResult[] = [];
  const declaredToolsPerTurn: number[] = [];
  const toolCallsPerTurn = new Map<string, number>();

  let cachedInputTokens = 0;
  let totalInputTokens = 0;
  let outputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let nonCompactionReplaceCount = 0;
  const seenUsageTurns = new Set<string>();

  let inCompaction = false;
  let compactionSummaryPending = false;
  let codexTurnIndex = 0;
  let cliSession = 0;
  let cliTurn = 0;

  function addUsage(raw: unknown, source: 'dsh-cli' | 'dsh-v4' | 'codex', turnHint?: string): void {
    const u = asRecord(raw);
    const codex = source === 'codex';
    const input = tokenCount(
      codex ? (u['input_tokens'] ?? u['inputTokens']) : (u['inputTokens'] ?? u['input_tokens']),
    ) ?? 0;
    const read = tokenCount(
      codex ? (u['cached_input_tokens'] ?? u['cacheReadTokens']) : (u['cacheReadTokens'] ?? u['cached_input_tokens']),
    ) ?? 0;
    const output = tokenCount(
      codex ? (u['output_tokens'] ?? u['outputTokens']) : (u['outputTokens'] ?? u['output_tokens']),
    );
    const outDetails = asRecord(u['output_tokens_details'] ?? u['completion_tokens_details']);
    const reasoning = tokenCount(
      u['reasoningTokens'] ?? u['reasoning_tokens'] ?? outDetails['reasoning_tokens'] ?? outDetails['reasoningTokens'],
    );

    const total = source === 'dsh-cli'
      ? input + read + (tokenCount(u['cacheWriteTokens']) ?? 0)
      : input;

    totalInputTokens += total;
    cachedInputTokens += Math.min(read, total);
    if (output !== undefined) outputTokens = (outputTokens ?? 0) + output;
    if (reasoning !== undefined) reasoningTokens = (reasoningTokens ?? 0) + reasoning;
    if (turnHint) seenUsageTurns.add(turnHint);
  }

  function addDshCall(id: unknown, tool: unknown, args: unknown, turnKey: string): void {
    const name = typeof tool === 'string' ? tool : 'unknown';
    const callId = typeof id === 'string' ? id : `call_${toolCalls.length}`;
    toolCalls.push({
      callId,
      name,
      argsKey: stableArgsKey(args),
      turnKey,
      isEdit: isEditToolName(name),
      isShell: SHELL_TOOL_NAMES.has(name.trim().toLowerCase()),
      isBashSearch: isExploratoryBashCommand(name, args),
    });
    toolCallsPerTurn.set(turnKey, (toolCallsPerTurn.get(turnKey) ?? 0) + 1);
  }

  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = asRecord(JSON.parse(line));
    } catch {
      continue;
    }

    const type = obj['type'];
    if (typeof type !== 'string') {
      // DSH v4 header line (no `type`, has `version: 4` & `id`)
      if (obj['version'] === 4 && typeof obj['id'] === 'string') {
        sawDsh = true;
      }
      continue;
    }

    // --- DSH 0.2.3+ headless `--json` CLI stream events ---
    if (
      type === 'session'
      || type === 'status'
      || type === 'tool_call'
      || type === 'tool_result'
      || type === 'final'
    ) {
      sawDsh = true;
      if (type === 'session') {
        cliSession += 1;
        cliTurn = 0;
      } else if (type === 'status') {
        const phase = obj['phase'];
        const turn = obj['turn'];
        if ((phase === 'turn_start' || phase === 'step_start') && typeof turn === 'number') {
          cliTurn = turn;
        }
        if (phase === 'step_end') addUsage(obj['usage'], 'dsh-cli', `dsh-cli:${cliSession}:${cliTurn}:${seenUsageTurns.size}`);
      } else if (type === 'tool_call') {
        addDshCall(obj['callId'], obj['tool'], obj['input'], `dsh-cli:${cliSession}:${cliTurn}`);
      } else if (type === 'tool_result') {
        const id = obj['callId'];
        toolResults.push({
          callId: typeof id === 'string' ? id : undefined,
          isError: obj['isError'] === true || obj['status'] === 'failed' || obj['status'] === 'error',
          outputBytes: extractTextBytes(obj['result']),
        });
      }
      continue; // final 可能带汇总 usage，只在 step_end 入账
    }

    // --- DSH session.v4.jsonl events ---
    if (type === 'request/header' || type === 'tool/call' || type === 'tool/result' || type === 'assistant/message' || type === 'system/message' || type.startsWith('turn/') || type.startsWith('step/') || type.startsWith('compaction/')) {
      sawDsh = true;
      const data = (obj['data'] && typeof obj['data'] === 'object' ? obj['data'] : {}) as Record<string, unknown>;

      if (type === 'compaction/start') {
        inCompaction = true;
      } else if (type === 'compaction/end') {
        inCompaction = false;
        compactionSummaryPending = false;
      } else if (type === 'compaction/summary' || type === 'compaction/prune') {
        compactionSummaryPending = true;
      }

      const surfaceOp = obj['surfaceOp'];
      if (
        surfaceOp
        && typeof surfaceOp === 'object'
        && (surfaceOp as Record<string, unknown>)['op'] === 'replace'
      ) {
        if (!inCompaction && !compactionSummaryPending) {
          nonCompactionReplaceCount += 1;
        }
        compactionSummaryPending = false;
      }

      if (type === 'request/header') {
        const header = data['header'] as Record<string, unknown> | undefined;
        if (header && Array.isArray(header['tools'])) {
          declaredToolsPerTurn.push(header['tools'].length);
        }
      } else if (type === 'tool/call') {
        const turnNum = typeof data['turn'] === 'number' ? data['turn'] : 0;
        addDshCall(data['callId'], data['name'], data['arguments'], `dsh:${turnNum}`);
      } else if (type === 'tool/result') {
        const msg = (data['message'] && typeof data['message'] === 'object' ? data['message'] : {}) as Record<string, unknown>;
        const isError = Boolean(msg['isError'] === true || data['error'] !== undefined);
        const outputBytes = extractTextBytes(msg['content']);
        const callId = typeof msg['toolCallId'] === 'string' ? msg['toolCallId'] : undefined;
        toolResults.push({ callId, isError, outputBytes });
      } else if (type === 'assistant/message') {
        addUsage(data['usage'], 'dsh-v4', `dsh-v4:${seenUsageTurns.size}`);
      }
      continue;
    }

    // --- Codex CLI `--json` JSONL events ---
    if (
      type === 'thread.started'
      || type === 'turn.started'
      || type === 'turn.completed'
      || type === 'item.started'
      || type === 'item.completed'
      || type === 'item.updated'
      || type === 'error'
    ) {
      sawCodex = true;
      if (type === 'turn.started') {
        codexTurnIndex += 1;
      } else if (type === 'turn.completed') {
        addUsage(obj['usage'], 'codex', `codex:${codexTurnIndex}`);
      } else if (type === 'item.completed') {
        const item = (obj['item'] && typeof obj['item'] === 'object' ? obj['item'] : {}) as Record<string, unknown>;
        const itemType = typeof item['type'] === 'string' ? item['type'] : '';
        const turnKey = `codex:${codexTurnIndex}`;
        const callId = typeof item['id'] === 'string' ? item['id'] : `codex_${toolCalls.length}`;

        if (itemType === 'command_execution') {
          const cmd = typeof item['command'] === 'string' ? item['command'] : '';
          toolCalls.push({
            callId,
            name: 'command_execution',
            argsKey: stableArgsKey({ command: cmd }),
            turnKey,
            isEdit: false,
            isShell: true,
            isBashSearch: isExploratoryBashCommand('command_execution', { command: cmd }),
          });
          toolCallsPerTurn.set(turnKey, (toolCallsPerTurn.get(turnKey) ?? 0) + 1);
          const exitCode = typeof item['exit_code'] === 'number' ? item['exit_code'] : 0;
          const status = typeof item['status'] === 'string' ? item['status'] : '';
          const outputBytes = extractTextBytes(item['aggregated_output'] ?? item['output'] ?? '');
          toolResults.push({
            callId,
            isError: exitCode !== 0 || status === 'failed',
            outputBytes,
          });
        } else if (itemType === 'mcp_tool_call') {
          const toolName = typeof item['tool'] === 'string' ? item['tool'] : 'mcp_tool_call';
          toolCalls.push({
            callId,
            name: toolName,
            argsKey: stableArgsKey(item['arguments']),
            turnKey,
            isEdit: isEditToolName(toolName),
            isShell: SHELL_TOOL_NAMES.has(toolName.trim().toLowerCase()),
            isBashSearch: isExploratoryBashCommand(toolName, item['arguments']),
          });
          toolCallsPerTurn.set(turnKey, (toolCallsPerTurn.get(turnKey) ?? 0) + 1);
          const hasErr = item['error'] !== undefined && item['error'] !== null;
          const status = typeof item['status'] === 'string' ? item['status'] : '';
          const outputBytes = extractTextBytes(item['result'] ?? item['error'] ?? '');
          toolResults.push({
            callId,
            isError: hasErr || status === 'failed',
            outputBytes,
          });
        } else if (itemType === 'file_change') {
          toolCalls.push({
            callId,
            name: 'file_change',
            argsKey: stableArgsKey(item['changes']),
            turnKey,
            isEdit: true,
            isShell: false,
            isBashSearch: false,
          });
          toolCallsPerTurn.set(turnKey, (toolCallsPerTurn.get(turnKey) ?? 0) + 1);
          const status = typeof item['status'] === 'string' ? item['status'] : '';
          toolResults.push({
            callId,
            isError: status === 'failed',
            outputBytes: extractTextBytes(item['changes'] ?? ''),
          });
        }
      }
    }
  }

  // Explore-before-edit & stage-appropriate tool usage calculation
  let editToolsFound = 0;
  let exploreCallsBeforeFirstEdit = 0;
  let seenFirstEdit = false;
  let exploreUsedCodeSymbols = false;
  let exploreUsedGraph = false;
  let postEditUsedWorkspaceDiff = false;
  let closureRecordedNote = false;
  let workbenchToolCalls = 0;
  let bashCalls = 0;
  let bashSearchCalls = 0;
  for (const tc of toolCalls) {
    const n = tc.name;
    if (WORKBENCH_TOOL_SET.has(n)) workbenchToolCalls += 1;
    if (tc.isShell) bashCalls += 1;
    if (tc.isBashSearch) bashSearchCalls += 1;
    if (n === 'note_record' || n === 'graph_maintain') closureRecordedNote = true;
    if (tc.isEdit) {
      editToolsFound += 1;
      seenFirstEdit = true;
    } else if (!seenFirstEdit) {
      exploreCallsBeforeFirstEdit += 1;
      if (n === 'code_symbols') exploreUsedCodeSymbols = true;
      if (n === 'graph_find' || n === 'graph_look') exploreUsedGraph = true;
    } else if (n === 'workspace_diff') {
      postEditUsedWorkspaceDiff = true;
    }
  }
  const explorePassed =
    editToolsFound > 0
      ? exploreCallsBeforeFirstEdit > 0
      : toolCalls.length > 0;

  // Stage-appropriateness score (0..1):
  // - Explore phase used structured WB tools (`code_symbols` or `graph_find`/`graph_look`)
  // - Low exploratory bash-search reliance (`bashSearchCalls <= 2`)
  // - Post-edit phase used `workspace_diff` (when edits occurred)
  const phaseChecks: boolean[] = [
    exploreUsedCodeSymbols || exploreUsedGraph,
    bashSearchCalls <= 2,
    ...(editToolsFound > 0 ? [postEditUsedWorkspaceDiff] : []),
  ];
  const phaseScore = phaseChecks.length > 0
    ? phaseChecks.filter(Boolean).length / phaseChecks.length
    : 0;

  // Duplicate + error call calculation (scoped by editEpoch so re-running tests after an edit is never flagged as wasted)
  const lastSeenEpoch = new Map<string, number>();
  let editEpoch = 0;
  let duplicateCalls = 0;
  for (const tc of toolCalls) {
    const signature = JSON.stringify([tc.name, tc.argsKey]);
    if (lastSeenEpoch.get(signature) === editEpoch) {
      duplicateCalls += 1;
    }
    lastSeenEpoch.set(signature, editEpoch);
    if (tc.isEdit) editEpoch += 1;
  }
  const errorCalls = toolResults.filter((r) => r.isError).length;
  const totalToolCalls = toolCalls.length;
  const toolCounts: Record<string, number> = {};
  for (const tc of toolCalls) {
    toolCounts[tc.name] = (toolCounts[tc.name] ?? 0) + 1;
  }
  const wastedCallRate = totalToolCalls > 0 ? (duplicateCalls + errorCalls) / totalToolCalls : 0;

  // Tool budget check (> 15)
  const maxTurnDispatch = Math.max(0, ...toolCallsPerTurn.values());
  const maxDeclared = Math.max(0, ...declaredToolsPerTurn);
  const maxToolsPerTurn = Math.max(maxTurnDispatch, maxDeclared);
  const exceedsToolBudget = maxToolsPerTurn > TOOL_BUDGET_LIMIT;

  // Output size stats
  const sizes = toolResults.map((r) => r.outputBytes);
  const maxBytes = sizes.length > 0 ? Math.max(...sizes) : 0;
  const p95Bytes = percentile95(sizes);
  const over16KiBCount = sizes.filter((s) => s > SIXTEEN_KIB).length;

  const hitRate = totalInputTokens > 0 ? cachedInputTokens / totalInputTokens : 0;
  const uncachedInputTokens = Math.max(0, totalInputTokens - cachedInputTokens);
  const turns = Math.max(seenUsageTurns.size, toolCallsPerTurn.size);
  const { gate, architecture } = readSqliteMetrics(input.sqliteDb);

  const sourceFormat: TrajectoryReport['sourceFormat'] =
    sawDsh && sawCodex ? 'mixed' : sawCodex ? 'codex' : 'dsh';

  return {
    sourceFormat,
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    turns,
    uncachedInputTokens,
    exploreBeforeEdit: {
      passed: explorePassed,
      exploreCallsBeforeFirstEdit,
      editToolsFound,
    },
    wastedCallRate,
    totalToolCalls,
    toolCounts,
    toolPrecision: {
      workbenchToolCalls,
      bashCalls,
      bashSearchCalls,
      phaseAppropriateness: {
        exploreUsedCodeSymbols,
        exploreUsedGraph,
        postEditUsedWorkspaceDiff,
        closureRecordedNote,
        score: phaseScore,
      },
    },
    duplicateCalls,
    errorCalls,
    maxToolsPerTurn,
    exceedsToolBudget,
    prefixCache: {
      cachedInputTokens,
      totalInputTokens,
      hitRate,
      nonCompactionReplaceCount,
    },
    toolOutputBytes: {
      p95: p95Bytes,
      max: maxBytes,
      over16KiBCount,
    },
    gate,
    architecture,
  };
}

export function renderTrajectoryMarkdown(report: TrajectoryReport): string {
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  const tp = report.toolPrecision ?? {
    workbenchToolCalls: 0,
    bashCalls: 0,
    bashSearchCalls: 0,
    phaseAppropriateness: {
      exploreUsedCodeSymbols: false,
      exploreUsedGraph: false,
      postEditUsedWorkspaceDiff: false,
      closureRecordedNote: false,
      score: 0,
    },
  };
  const pa = tp.phaseAppropriateness;
  const uncachedIn =
    report.uncachedInputTokens ??
    Math.max(0, report.prefixCache.totalInputTokens - report.prefixCache.cachedInputTokens);
  return [
    '## Trajectory Analysis Report',
    '',
    `- **Source Format**: \`${report.sourceFormat}\` (turns=${report.turns ?? 0})`,
    `- **Explore Before Edit**: ${report.exploreBeforeEdit.passed ? 'PASS' : 'FAIL'} (${report.exploreBeforeEdit.exploreCallsBeforeFirstEdit} explore calls before first edit; ${report.exploreBeforeEdit.editToolsFound} edit calls total)`,
    `- **Tool Calls & Waste**: ${report.totalToolCalls} total, ${report.duplicateCalls} duplicates, ${report.errorCalls} errors (${pct(report.wastedCallRate)} wasted)`,
    `- **Tool Precision**: WB=${tp.workbenchToolCalls}, bash=${tp.bashCalls} (exploratory search=${tp.bashSearchCalls}), phaseScore=${pct(pa.score)} (code_symbols=${pa.exploreUsedCodeSymbols}, graph=${pa.exploreUsedGraph}, diff=${pa.postEditUsedWorkspaceDiff}, note=${pa.closureRecordedNote})`,
    `- **Tool Budget (<= 15)**: max=${report.maxToolsPerTurn} (${report.exceedsToolBudget ? 'EXCEEDED' : 'OK'})`,
    `- **Tokens & Prefix Cache**: uncachedIn=${uncachedIn}, output=${report.outputTokens ?? 'n/a'}${report.reasoningTokens !== undefined ? `, reasoning=${report.reasoningTokens}` : ''}, cached=${report.prefixCache.cachedInputTokens}/${report.prefixCache.totalInputTokens} (${pct(report.prefixCache.hitRate)}), non-compaction replaces=${report.prefixCache.nonCompactionReplaceCount}`,
    `- **Tool Output Bytes**: p95=${report.toolOutputBytes.p95}, max=${report.toolOutputBytes.max}, >16KiB=${report.toolOutputBytes.over16KiBCount}`,
    `- **Quality Gate**: attempts=${report.gate.attempts}, firstPass=${report.gate.firstPass}, healedWithinLimit=${report.gate.healedWithinLimit}, escalated=${report.gate.escalated}, k3Unknown=${report.gate.k3UnknownCount}`,
    `- **Architecture & Notes**: snapshots=${report.architecture.snapshotsCount}, latestFindings=${report.architecture.latestFindingsTotal} (undeclared=${report.architecture.undeclaredCount}, cycles=${report.architecture.cycleCount}), notes=${report.architecture.noteCount} (stale=${report.architecture.staleNoteCount})`,
    '',
  ].join('\n');
}
