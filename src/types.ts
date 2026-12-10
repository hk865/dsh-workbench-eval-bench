export type BenchmarkTaskKind = 'public_issue' | 'greenfield';

export interface BenchmarkTask {
  id: string;
  kind: BenchmarkTaskKind;
  domain: string;
  languages: string[];
  title: string;
  repoUrl?: string;
  baseCommit?: string;
  sparsePaths?: string[];
  starterPath?: string;
  smokeCommand: string;
  verifyCommand: string;
  prompt: string;
  constraints?: string[];
  expectedArtifacts?: string[];
}

export interface BenchmarkManifest {
  version: number;
  tasks: BenchmarkTask[];
}

export interface ToolPrecisionMetrics {
  workbenchToolCalls: number;
  bashCalls: number;
  /** Exploratory shell calls (grep/rg/find/sed/awk/git diff/git status/cat/ls) that structured tools can replace. */
  bashSearchCalls: number;
  phaseAppropriateness: {
    exploreUsedCodeSymbols: boolean;
    exploreUsedGraph: boolean;
    postEditUsedWorkspaceDiff: boolean;
    closureRecordedNote: boolean;
    /** 0..1 score summarizing stage-appropriate structured tool usage. */
    score: number;
  };
}

export interface TrajectoryReport {
  sourceFormat: 'dsh' | 'codex' | 'mixed';
  /** Sum of reported output tokens. Absent when no event reports output usage. */
  outputTokens?: number;
  /** Sum of reported reasoning/thinking tokens when provided by the runner. */
  reasoningTokens?: number;
  /** Distinct LLM turn/step count observed in the trajectory. */
  turns: number;
  /** Total input tokens minus cached input tokens. */
  uncachedInputTokens: number;
  exploreBeforeEdit: {
    passed: boolean;
    exploreCallsBeforeFirstEdit: number;
    editToolsFound: number;
  };
  wastedCallRate: number;
  totalToolCalls: number;
  toolCounts: Record<string, number>;
  toolPrecision: ToolPrecisionMetrics;
  duplicateCalls: number;
  errorCalls: number;
  maxToolsPerTurn: number;
  exceedsToolBudget: boolean;
  prefixCache: {
    cachedInputTokens: number;
    totalInputTokens: number;
    hitRate: number;
    nonCompactionReplaceCount: number;
  };
  toolOutputBytes: {
    p95: number;
    max: number;
    over16KiBCount: number;
  };
  gate: {
    attempts: number;
    firstPass: boolean;
    healedWithinLimit: boolean;
    escalated: boolean;
    k3UnknownCount: number;
  };
  architecture: {
    snapshotsCount: number;
    latestFindingsTotal: number;
    undeclaredCount: number;
    cycleCount: number;
    noteCount: number;
    staleNoteCount: number;
  };
}
