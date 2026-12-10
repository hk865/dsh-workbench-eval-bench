import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_CODEX_BIN = '/home/hyh001/.local/bin/codex';

export interface CuratedTaskResult {
  deLeakedPrompt: string;
  verificationChecklist: string[];
  potentialPitfalls: string[];
  seedNotes: string[];
}

export type JudgeAttribution = 'model_miss' | 'workbench_gap' | 'environment' | 'clean';

export interface JudgeDiffResult {
  scores: {
    boundaryClarity: number;
    readability: number;
    minimalChange: number;
    testSpecificity: number;
  };
  overall: number;
  evidence: string[];
  attribution: JudgeAttribution;
  recommendations: string[];
}

export interface CodexExecOptions {
  cwd: string;
  prompt: string;
  schema: Record<string, unknown>;
  model?: string;
  codexBin?: string;
  timeoutMs?: number;
  skipGitRepoCheck?: boolean;
}

export interface CodexExecRawResult<T> {
  parsed: T;
  rawOutput: string;
  eventsJsonl: string;
  stderr: string;
}

const CURATE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['deLeakedPrompt', 'verificationChecklist', 'potentialPitfalls', 'seedNotes'],
  properties: {
    deLeakedPrompt: { type: 'string' },
    verificationChecklist: { type: 'array', items: { type: 'string' } },
    potentialPitfalls: { type: 'array', items: { type: 'string' } },
    seedNotes: { type: 'array', items: { type: 'string' } },
  },
};

const JUDGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['scores', 'overall', 'evidence', 'attribution', 'recommendations'],
  properties: {
    scores: {
      type: 'object',
      additionalProperties: false,
      required: ['boundaryClarity', 'readability', 'minimalChange', 'testSpecificity'],
      properties: {
        boundaryClarity: { type: 'number', minimum: 0, maximum: 10 },
        readability: { type: 'number', minimum: 0, maximum: 10 },
        minimalChange: { type: 'number', minimum: 0, maximum: 10 },
        testSpecificity: { type: 'number', minimum: 0, maximum: 10 },
      },
    },
    overall: { type: 'number', minimum: 0, maximum: 10 },
    evidence: { type: 'array', items: { type: 'string' } },
    attribution: {
      type: 'string',
      enum: ['model_miss', 'workbench_gap', 'environment', 'clean'],
    },
    recommendations: { type: 'array', items: { type: 'string' } },
  },
};

/**
 * Strip any `.workbench/` file diff hunks from a unified git diff so the
 * independent judge evaluates code quality without seeing workbench notes/metadata.
 */
export function stripWorkbenchDiffSections(unifiedDiff: string): string {
  const lines = unifiedDiff.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const isWorkbench = /\s[ab]\/\.workbench(?:\/|\s|$)/.test(line) || line.includes(' .workbench/');
      skipping = isWorkbench;
      if (!skipping) {
        kept.push(line);
      }
      continue;
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  return kept.join('\n').trim();
}

export async function runCodexStructured<T>(opts: CodexExecOptions): Promise<CodexExecRawResult<T>> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-eval-codex-'));
  const schemaPath = join(tmpDir, 'schema.json');
  const outPath = join(tmpDir, 'out.json');
  writeFileSync(schemaPath, JSON.stringify(opts.schema, null, 2), 'utf8');

  const args = [
    'exec',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--json',
    '--output-schema',
    schemaPath,
    '-o',
    outPath,
    '-C',
    opts.cwd,
  ];
  if (opts.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (opts.model) {
    args.push('--model', opts.model);
  }
  // Pass '-' so Codex reads prompt from stdin and receives immediate EOF (avoids ARG_MAX and stdin hang)
  args.push('-');

  try {
    const { stdout, stderr, exitCode } = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
    }>((resolvePromise, rejectPromise) => {
      const child = spawn(opts.codexBin ?? DEFAULT_CODEX_BIN, args, {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          rejectPromise(new Error(`Codex CLI timed out after ${opts.timeoutMs ?? 120_000}ms`));
        }
      }, opts.timeoutMs ?? 120_000);

      child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
      child.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          rejectPromise(err);
        }
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolvePromise({
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            exitCode: code,
          });
        }
      });

      child.stdin.end(opts.prompt, 'utf8');
    });

    if (exitCode !== 0) {
      throw Object.assign(new Error(`Codex exited with code ${exitCode}`), { stdout, stderr });
    }
    const rawOutput = readFileSync(outPath, 'utf8').trim();
    const parsed = JSON.parse(rawOutput) as T;
    return {
      parsed,
      rawOutput,
      eventsJsonl: stdout,
      stderr,
    };
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    const detail = [
      execErr.message ?? String(err),
      execErr.stderr ? `STDERR:\n${execErr.stderr.trim()}` : '',
      execErr.stdout ? `STDOUT:\n${execErr.stdout.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    throw new Error(`Codex CLI execution failed: ${detail}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface CurateBenchmarkTaskOptions {
  taskId: string;
  cwd: string;
  rawTaskDescription: string;
  model?: string;
  codexBin?: string;
  timeoutMs?: number;
  skipGitRepoCheck?: boolean;
}

export async function curateBenchmarkTask(
  opts: CurateBenchmarkTaskOptions,
): Promise<CodexExecRawResult<CuratedTaskResult>> {
  const prompt = [
    `You are curating benchmark task "${opts.taskId}" in workspace "${opts.cwd}".`,
    'Inspect the workspace read-only if helpful, then produce a clean, de-leaked engineering prompt (no spoilers or exact target line patches),',
    'a concrete verification checklist, potential engineering pitfalls, and concise seed notes for an architecture/knowledge graph.',
    '',
    'Raw task description:',
    opts.rawTaskDescription,
  ].join('\n');

  return runCodexStructured<CuratedTaskResult>({
    cwd: opts.cwd,
    prompt,
    schema: CURATE_SCHEMA,
    model: opts.model,
    codexBin: opts.codexBin,
    timeoutMs: opts.timeoutMs,
    skipGitRepoCheck: opts.skipGitRepoCheck,
  });
}

export interface JudgeDiffOptions {
  taskId: string;
  cwd: string;
  taskPrompt: string;
  unifiedDiff: string;
  verifierPassed: boolean;
  verifierOutput?: string;
  model?: string;
  codexBin?: string;
  timeoutMs?: number;
  skipGitRepoCheck?: boolean;
}

export async function judgeDiffWithCodex(
  opts: JudgeDiffOptions,
): Promise<CodexExecRawResult<JudgeDiffResult>> {
  const sanitizedDiff = stripWorkbenchDiffSections(opts.unifiedDiff);
  const clippedDiff =
    sanitizedDiff.length > 24_000
      ? `${sanitizedDiff.slice(0, 24_000)}\n... [truncated]`
      : sanitizedDiff;

  const prompt = [
    `You are an independent strict code reviewer judging a solution diff for task "${opts.taskId}".`,
    'Note: .workbench/ files have been excluded so you judge only source/test changes objectively.',
    '',
    `Task prompt:\n${opts.taskPrompt}`,
    '',
    `Deterministic verifier passed: ${opts.verifierPassed}`,
    opts.verifierOutput ? `Verifier output (tail):\n${opts.verifierOutput.slice(-2000)}` : '',
    '',
    'Unified diff:',
    '```diff',
    clippedDiff || '(empty diff)',
    '```',
    '',
    'Score boundaryClarity, readability, minimalChange, testSpecificity (0-10), compute overall (0-10),',
    'list concrete evidence strings citing files/symbols from the diff, choose attribution (model_miss | workbench_gap | environment | clean),',
    'and provide actionable recommendations.',
  ]
    .filter(Boolean)
    .join('\n');

  return runCodexStructured<JudgeDiffResult>({
    cwd: opts.cwd,
    prompt,
    schema: JUDGE_SCHEMA,
    model: opts.model,
    codexBin: opts.codexBin,
    timeoutMs: opts.timeoutMs,
    skipGitRepoCheck: opts.skipGitRepoCheck,
  });
}
