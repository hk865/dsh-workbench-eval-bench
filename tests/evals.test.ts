import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '../scripts/fetch-repos.js';
import { stripWorkbenchDiffSections } from '../src/codex-bridge.js';
import {
  buildArmInvocation,
  countWorkbenchToolCalls,
  parseCliArgs,
  renderPairedAbMarkdown,
  resolveWorkbenchPatchPath,
  runPairedAb,
  type ArmOutcome,
} from '../src/run-ab.js';
import { analyzeTrajectory, renderTrajectoryMarkdown } from '../src/trajectory-analyzer.js';
import type { BenchmarkTask, TrajectoryReport } from '../src/types.js';

const TESTS_DIR = fileURLToPath(new URL('.', import.meta.url));
const EVALS_ROOT = resolve(TESTS_DIR, '..');

describe('evals/manifest.json', () => {
  it('defines 17 cross-domain tasks (13 public_issue + 4 greenfield) with verified URLs and SHAs', () => {
    const manifest = loadManifest(join(EVALS_ROOT, 'manifest.json'));
    expect(manifest.version).toBe(1);
    expect(manifest.tasks).toHaveLength(17);

    const ids = manifest.tasks.map((t) => t.id);
    expect(new Set(ids).size).toBe(17);

    const expectedIds = [
      'sci-sklearn',
      'db-duckdb',
      'kernel-xv6',
      'kernel-linux-mm',
      'infer-llamacpp',
      'infer-vllm',
      'cann-ascend',
      'slam-gtsam',
      'embed-freertos',
      'fe-tanstack-query',
      'be-hono',
      'pay-stripe-node',
      'stripe-request-sender',
      'biz-payment-ledger',
      'biz-order-inventory-integration',
      'sci-sparse-solver-opt',
      'sci-pose-graph-opt',
    ];
    for (const id of expectedIds) {
      expect(ids).toContain(id);
    }

    const publicTasks = manifest.tasks.filter((t) => t.kind === 'public_issue');
    const greenfieldTasks = manifest.tasks.filter((t) => t.kind === 'greenfield');
    expect(publicTasks).toHaveLength(13);
    expect(greenfieldTasks).toHaveLength(4);

    for (const task of publicTasks) {
      expect(task.repoUrl).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\.git$/);
      expect(task.baseCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(task.prompt.length).toBeGreaterThan(20);
    }

    for (const task of greenfieldTasks) {
      expect(task.starterPath).toBeTruthy();
      expect(existsSync(join(EVALS_ROOT, task.starterPath!))).toBe(true);
    }
  });
});

describe('trajectory-analyzer.ts', () => {
  it('analyzes DSH session.v4.jsonl metrics, tool budget, non-compaction replaces, >16KiB outputs, and :memory: SQLite workbench_* tables', () => {
    const hugeOutput = 'x'.repeat(17 * 1024);
    const dshLines = [
      JSON.stringify({ version: 4, id: 'sess-1', createdAt: 1700000000000, isSeeded: false }),
      JSON.stringify({
        type: 'request/header',
        seq: 1,
        time: 1,
        data: {
          reason: 'initial',
          header: {
            config: { provider: 'deepseek', model: 'deepseek-chat' },
            tools: Array.from({ length: 16 }, (_, i) => ({ name: `tool_${i}` })),
          },
        },
      }),
      // Legitimate compaction replace (should NOT increment nonCompactionReplaceCount)
      JSON.stringify({ type: 'compaction/start', seq: 2, time: 2, data: { compactionId: 'c1', turn: 1 } }),
      JSON.stringify({ type: 'compaction/summary', seq: 3, time: 3, data: { compactionId: 'c1', turn: 1 } }),
      JSON.stringify({
        type: 'system/message',
        seq: 4,
        time: 4,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'rebuilt' }] } },
      }),
      JSON.stringify({ type: 'compaction/end', seq: 5, time: 5, data: { compactionId: 'c1', turn: 1 } }),
      // Unexpected mid-session surface replace outside compaction (MUST increment nonCompactionReplaceCount)
      JSON.stringify({
        type: 'system/message',
        seq: 6,
        time: 6,
        surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 },
        data: { turn: 2, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'mutated' }] } },
      }),
      // Explore before edit: 2 read/symbol calls, then 1 duplicate read, then 1 edit
      JSON.stringify({ type: 'tool/call', seq: 7, time: 7, data: { turn: 2, step: 1, callId: 'c1', name: 'code_symbols', arguments: '{"path":"src/a.ts"}' } }),
      JSON.stringify({ type: 'tool/result', seq: 8, time: 8, surfaceOp: 'append', data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } } }),
      JSON.stringify({ type: 'tool/call', seq: 9, time: 9, data: { turn: 2, step: 1, callId: 'c2', name: 'read', arguments: '{"path":"src/a.ts"}' } }),
      JSON.stringify({ type: 'tool/result', seq: 10, time: 10, surfaceOp: 'append', data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: hugeOutput }] } } }),
      // Duplicate call + error result
      JSON.stringify({ type: 'tool/call', seq: 11, time: 11, data: { turn: 2, step: 2, callId: 'c3', name: 'read', arguments: '{"path":"src/a.ts"}' } }),
      JSON.stringify({ type: 'tool/result', seq: 12, time: 12, surfaceOp: 'append', data: { turn: 2, step: 2, message: { role: 'tool', toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'ENOENT' }] } } }),
      // Edit call
      JSON.stringify({ type: 'tool/call', seq: 13, time: 13, data: { turn: 2, step: 3, callId: 'c4', name: 'edit_file', arguments: '{"path":"src/a.ts"}' } }),
      JSON.stringify({ type: 'tool/result', seq: 14, time: 14, surfaceOp: 'append', data: { turn: 2, step: 3, message: { role: 'tool', toolCallId: 'c4', content: [{ type: 'text', text: 'edited' }] } } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 15,
        time: 15,
        surfaceOp: 'append',
        data: {
          turn: 2,
          step: 3,
          message: { role: 'assistant', content: [] },
          stream: [],
          usage: { inputTokens: 1000, outputTokens: 150, cacheReadTokens: 800 },
        },
      }),
    ].join('\n');

    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE workbench_gate_runs (
        id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, pr_number INTEGER,
        attempt INTEGER NOT NULL, verdict TEXT NOT NULL, k3_effects TEXT NOT NULL,
        reviewer_session_id TEXT, evidence_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE workbench_arch_snapshots (
        id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, commit_oid TEXT NOT NULL,
        kind TEXT NOT NULL, summary_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE workbench_knowledge_files (
        repo_key TEXT NOT NULL, line_ref TEXT NOT NULL, path TEXT NOT NULL,
        kind TEXT NOT NULL, blob_sha TEXT NOT NULL, verify_state TEXT,
        verify_reason TEXT, meta_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_key, line_ref, path)
      );
    `);

    db.prepare(
      'INSERT INTO workbench_gate_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('g1', 't1', null, 1, 'retry', 'unknown', null, '{}', '2026-12-02T00:00:01Z');
    db.prepare(
      'INSERT INTO workbench_gate_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('g2', 't1', 42, 2, 'pass', 'none', 'rev-1', '{}', '2026-12-02T00:00:02Z');

    db.prepare(
      'INSERT INTO workbench_arch_snapshots VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      's1',
      'repo1',
      'abc123',
      'formal_diff',
      JSON.stringify({ total: 3, byKind: { import_undeclared: 2, cycle: 1, ungrouped: 0 } }),
      '{}',
      '2026-12-02T00:00:03Z',
    );

    db.prepare(
      'INSERT INTO workbench_knowledge_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('repo1', 'HEAD', '.workbench/notes/a/1.md', 'note', 'sha1', null, null, '{}', '2026-12-02T00:00:01Z');
    db.prepare(
      'INSERT INTO workbench_knowledge_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('repo1', 'HEAD', '.workbench/notes/a/2.md', 'note', 'sha2', 'needs_verification', 'external_edit', '{}', '2026-12-02T00:00:02Z');

    const report = analyzeTrajectory({ jsonlContent: dshLines, sqliteDb: db });
    db.close();

    expect(report.sourceFormat).toBe('dsh');
    expect(report.exploreBeforeEdit).toEqual({
      passed: true,
      exploreCallsBeforeFirstEdit: 3,
      editToolsFound: 1,
    });
    expect(report.totalToolCalls).toBe(4);
    expect(report.duplicateCalls).toBe(1);
    expect(report.errorCalls).toBe(1);
    expect(report.wastedCallRate).toBeCloseTo(0.5);
    expect(report.maxToolsPerTurn).toBe(16);
    expect(report.exceedsToolBudget).toBe(true);
    expect(report.prefixCache.cachedInputTokens).toBe(800);
    expect(report.prefixCache.totalInputTokens).toBe(1000);
    expect(report.prefixCache.hitRate).toBeCloseTo(0.8);
    expect(report.prefixCache.nonCompactionReplaceCount).toBe(1);
    expect(report.toolOutputBytes.over16KiBCount).toBe(1);
    expect(report.toolOutputBytes.max).toBe(17 * 1024);
    expect(report.gate).toEqual({
      attempts: 2,
      firstPass: false,
      healedWithinLimit: true,
      escalated: false,
      k3UnknownCount: 1,
    });
    expect(report.architecture).toEqual({
      snapshotsCount: 1,
      latestFindingsTotal: 3,
      undeclaredCount: 2,
      cycleCount: 1,
      noteCount: 2,
      staleNoteCount: 1,
    });

    const md = renderTrajectoryMarkdown(report);
    expect(md).toContain('## Trajectory Analysis Report');
    expect(md).toContain('EXCEEDED');
  });

  it('parses Codex CLI --json JSONL events and detects edit-before-explore', () => {
    const codexJsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'file_change',
          changes: [{ path: 'src/app.ts', kind: 'update' }],
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'command_execution',
          command: 'node smoke.test.mjs',
          aggregated_output: 'ok\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50 },
      }),
    ].join('\n');

    const report = analyzeTrajectory({ jsonlContent: codexJsonl });
    expect(report.sourceFormat).toBe('codex');
    expect(report.exploreBeforeEdit.passed).toBe(false);
    expect(report.exploreBeforeEdit.exploreCallsBeforeFirstEdit).toBe(0);
    expect(report.exploreBeforeEdit.editToolsFound).toBe(1);
    expect(report.maxToolsPerTurn).toBe(2);
    expect(report.exceedsToolBudget).toBe(false);
    expect(report.prefixCache.hitRate).toBeCloseTo(0.6);
  });
});

describe('codex-bridge.ts', () => {
  it('strips .workbench/ diff sections before independent judging', () => {
    const rawDiff = [
      'diff --git a/.workbench/notes/api/note.md b/.workbench/notes/api/note.md',
      'index 111..222 100644',
      '--- a/.workbench/notes/api/note.md',
      '+++ b/.workbench/notes/api/note.md',
      '@@ -1 +1 @@',
      '-old note',
      '+secret workbench note',
      'diff --git a/src/ledger/service.ts b/src/ledger/service.ts',
      'index 333..444 100644',
      '--- a/src/ledger/service.ts',
      '+++ b/src/ledger/service.ts',
      '@@ -1 +1 @@',
      '-old code',
      '+new code',
    ].join('\n');

    const stripped = stripWorkbenchDiffSections(rawDiff);
    expect(stripped).not.toContain('.workbench/');
    expect(stripped).not.toContain('secret workbench note');
    expect(stripped).toContain('diff --git a/src/ledger/service.ts b/src/ledger/service.ts');
    expect(stripped).toContain('+new code');
  });
});

describe('greenfield benchmark starters', () => {
  it('every greenfield starter passes smokeCommand and fails verifyCommand', () => {
    const manifest = loadManifest(join(EVALS_ROOT, 'manifest.json'));
    const greenfield = manifest.tasks.filter((t) => t.kind === 'greenfield');
    expect(greenfield).toHaveLength(4);

    for (const task of greenfield) {
      const cwd = join(EVALS_ROOT, task.starterPath!);
      const smokeOut = execFileSync('bash', ['-lc', task.smokeCommand], { cwd, encoding: 'utf8' });
      expect(smokeOut).toContain('passed');

      let verifyFailed = false;
      try {
        execFileSync('bash', ['-lc', task.verifyCommand], { cwd, encoding: 'utf8', stdio: 'pipe' });
      } catch {
        verifyFailed = true;
      }
      expect(verifyFailed, `${task.id} starter should fail ${task.verifyCommand}`).toBe(true);
    }
  });
});

describe('run-ab.ts', () => {
  const sampleTask: BenchmarkTask = {
    id: 'sample-task',
    kind: 'greenfield',
    domain: 'backend',
    languages: ['typescript'],
    title: 'Sample A/B Task',
    smokeCommand: 'npm run smoke',
    verifyCommand: 'npm test',
    prompt: 'Implement the missing ledger validation without breaking existing tests.',
  };

  it('resolves dsh-workbench/cordis.patch.yml by default and returns null for missing explicit path', () => {
    const defaultResolved = resolveWorkbenchPatchPath();
    expect(defaultResolved).toBe(resolve(EVALS_ROOT, '../dsh-workbench/cordis.patch.yml'));
    expect(defaultResolved && existsSync(defaultResolved)).toBe(true);

    const missingExplicit = resolveWorkbenchPatchPath({
      patchPath: join(EVALS_ROOT, 'does-not-exist-cordis.patch.yml'),
    });
    expect(missingExplicit).toBeNull();
  });

  it('fails fast when explicit --patch does not exist for dsh treatment arm', () => {
    const missingPatch = join(EVALS_ROOT, 'non-existent-patch.yml');
    expect(() =>
      buildArmInvocation(sampleTask, 'treatment', 'dsh', { patchPath: missingPatch }),
    ).toThrow(/cordis\.patch\.yml/);
  });

  it('uses identical prompts for control and treatment arms and attaches --patch only to dsh treatment', () => {
    const controlInv = buildArmInvocation(sampleTask, 'control', 'dsh', { armDir: '/tmp/ctrl' });
    const treatmentInv = buildArmInvocation(sampleTask, 'treatment', 'dsh', { armDir: '/tmp/treat' });

    expect(controlInv.prompt).toBe(sampleTask.prompt);
    expect(treatmentInv.prompt).toBe(sampleTask.prompt);
    expect(controlInv.prompt).toBe(treatmentInv.prompt);

    expect(controlInv.workbenchPatchPath).toBeNull();
    expect(controlInv.args).toEqual(['--profile', 'headless', '--json', '-']);
    expect(controlInv.args).not.toContain('--patch');

    const expectedPatch = resolve(EVALS_ROOT, '../dsh-workbench/cordis.patch.yml');
    expect(treatmentInv.workbenchPatchPath).toBe(expectedPatch);
    expect(treatmentInv.args).toEqual(['--profile', 'headless', '--patch', expectedPatch, '--json', '-']);
    expect(treatmentInv.args.indexOf('--patch')).toBeLessThan(treatmentInv.args.indexOf('--json'));
  });

  it('blocks codex runner unless allowCodexBaseline is true, and builds args when allowed', async () => {
    expect(() => buildArmInvocation(sampleTask, 'control', 'codex', {})).toThrow(/--allow-codex-baseline/);
    await expect(
      runPairedAb({ taskId: 'biz-payment-ledger', runner: 'codex' }),
    ).rejects.toThrow(/--allow-codex-baseline/);

    const codexCtrl = buildArmInvocation(sampleTask, 'control', 'codex', {
      armDir: '/tmp/codex-ctrl',
      allowCodexBaseline: true,
      model: 'gpt-5-codex',
    });
    const codexTreat = buildArmInvocation(sampleTask, 'treatment', 'codex', {
      armDir: '/tmp/codex-treat',
      allowCodexBaseline: true,
      model: 'gpt-5-codex',
    });

    expect(codexCtrl.prompt).toBe(sampleTask.prompt);
    expect(codexTreat.prompt).toBe(sampleTask.prompt);
    expect(codexCtrl.workbenchPatchPath).toBeNull();
    expect(codexTreat.workbenchPatchPath).toBeNull();
    expect(codexCtrl.args).toContain('--model');
    expect(codexCtrl.args).toContain('gpt-5-codex');
  });

  it('counts Workbench tool calls and renders Workbench Patch and Workbench Tool Calls in markdown', () => {
    const baseTrajectory: TrajectoryReport = {
      sourceFormat: 'dsh',
      exploreBeforeEdit: { passed: true, exploreCallsBeforeFirstEdit: 2, editToolsFound: 1 },
      wastedCallRate: 0,
      totalToolCalls: 10,
      toolCounts: {
        code_symbols: 2,
        workspace_diff: 1,
        graph_look: 1,
        graph_find: 1,
        note_record: 1,
        graph_lint: 1,
        graph_maintain: 1,
        epic_plan: 1,
        read: 1,
      },
      duplicateCalls: 0,
      errorCalls: 0,
      maxToolsPerTurn: 6,
      exceedsToolBudget: false,
      prefixCache: { cachedInputTokens: 500, totalInputTokens: 1000, hitRate: 0.5, nonCompactionReplaceCount: 0 },
      toolOutputBytes: { p95: 512, max: 1024, over16KiBCount: 0 },
      gate: { attempts: 1, firstPass: true, healedWithinLimit: false, escalated: false, k3UnknownCount: 0 },
      architecture: {
        snapshotsCount: 1,
        latestFindingsTotal: 0,
        undeclaredCount: 0,
        cycleCount: 0,
        noteCount: 1,
        staleNoteCount: 0,
      },
    };

    expect(countWorkbenchToolCalls(baseTrajectory.toolCounts)).toBe(9);

    const controlOutcome: ArmOutcome = {
      arm: 'control',
      workDir: '/tmp/ctrl',
      dshHome: '/tmp/ctrl-home',
      runner: 'dsh',
      exitCode: 0,
      durationMs: 1200,
      smokePassed: true,
      verifyPassed: false,
      verifyOutput: '',
      diffBytes: 100,
      workbenchPatchPath: null,
      workbenchToolCalls: 0,
      trajectory: { ...baseTrajectory, toolCounts: { read: 1 }, totalToolCalls: 1 },
    };

    const patchFile = resolve(EVALS_ROOT, '../dsh-workbench/cordis.patch.yml');
    const treatmentOutcome: ArmOutcome = {
      arm: 'treatment',
      workDir: '/tmp/treat',
      dshHome: '/tmp/treat-home',
      runner: 'dsh',
      exitCode: 0,
      durationMs: 1500,
      smokePassed: true,
      verifyPassed: true,
      verifyOutput: '',
      diffBytes: 250,
      workbenchPatchPath: patchFile,
      workbenchToolCalls: countWorkbenchToolCalls(baseTrajectory.toolCounts),
      trajectory: baseTrajectory,
    };

    const md = renderPairedAbMarkdown(sampleTask, controlOutcome, treatmentOutcome);
    expect(md).toContain(`| Workbench Patch | none | ${patchFile} |`);
    expect(md).toContain('| Workbench Tool Calls | 0 | 9 |');
  });

  it('defaults CLI runner to dsh and parses --patch and --allow-codex-baseline', () => {
    const defaultOpts = parseCliArgs(['--task', 'biz-payment-ledger']);
    expect(defaultOpts.runner).toBe('dsh');
    expect(defaultOpts.allowCodexBaseline).toBe(false);
    expect(defaultOpts.patchPath).toBeUndefined();

    const codexOpts = parseCliArgs([
      '--task',
      'biz-payment-ledger',
      '--runner',
      'codex',
      '--allow-codex-baseline',
      '--patch',
      './custom.patch.yml',
    ]);
    expect(codexOpts.runner).toBe('codex');
    expect(codexOpts.allowCodexBaseline).toBe(true);
    expect(codexOpts.patchPath).toBe(resolve('./custom.patch.yml'));

    const timeoutOpts = parseCliArgs(['--task', 'biz-payment-ledger', '--timeout-ms', '300000']);
    expect(timeoutOpts.timeoutMs).toBe(300000);
    for (const bad of ['', '0', '-1', '1.5', '2147483648']) {
      expect(() => parseCliArgs(['--task', 'biz-payment-ledger', '--timeout-ms', bad])).toThrow();
    }
  });

  it('parses DSH 0.2.3 CLI --json events, editEpoch duplicates, outputTokens, and bounded cache hit rate', () => {
    const analyze = (...events: Record<string, unknown>[]) =>
      analyzeTrajectory({ jsonlContent: events.map((e) => JSON.stringify(e)).join('\n') });

    const usage = {
      inputTokens: 2266,
      cacheReadTokens: 21760,
      cacheWriteTokens: 0,
      outputTokens: 1353,
      totalTokens: 25379,
    };
    const end = { type: 'status', phase: 'step_end', turn: 1, step: 10, usage };
    const s = analyze({ type: 'session', sessionId: 's' }, end, { type: 'final', usage });
    expect(s.sourceFormat).toBe('dsh');
    expect(s.prefixCache.totalInputTokens).toBe(24026);
    expect(s.prefixCache.cachedInputTokens).toBe(21760);
    expect(s.prefixCache.hitRate).toBeCloseTo(21760 / 24026);
    expect(s.outputTokens).toBe(1353);

    const mixed = analyze(
      { ...end, usage: { inputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 1 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 20, cacheReadTokens: 8 } } },
      { type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 12, output_tokens: 4 } },
    );
    expect(mixed.sourceFormat).toBe('mixed');
    expect(mixed.prefixCache.totalInputTokens).toBe(60);
    expect(mixed.prefixCache.cachedInputTokens).toBe(25);
    expect(mixed.prefixCache.hitRate).toBeCloseTo(25 / 60);
    expect(mixed.outputTokens).toBe(5);

    const call = (id: string, tool: string, input: unknown) => ({ type: 'tool_call', callId: id, tool, input });
    const run = (id: string) => call(id, 'bash', { command: 'npm test' });
    const r = analyze(
      { type: 'status', phase: 'turn_start', turn: 1 },
      run('a'),
      run('b'),
      call('c', 'edit', { file_path: 'x.ts' }),
      { type: 'status', phase: 'step_start', turn: 2, step: 1 },
      run('d'),
      run('e'),
      { type: 'tool_result', callId: 'a', status: 'completed', result: '中文' },
      { type: 'tool_result', callId: 'b', status: 'failed', isError: false, result: { x: 1 } },
      { type: 'tool_result', callId: 'c', status: 'error', result: '' },
      { type: 'tool_result', callId: 'd', status: 'completed', isError: true, result: '' },
    );
    expect(r.toolCounts).toEqual({ bash: 4, edit: 1 });
    expect(r.duplicateCalls).toBe(2); // b 和 e；编辑后首次重跑 d 合法
    expect(r.errorCalls).toBe(3);
    expect(r.maxToolsPerTurn).toBe(3);
    expect(r.exploreBeforeEdit.exploreCallsBeforeFirstEdit).toBe(2);
    expect(r.toolOutputBytes.max).toBe(Buffer.byteLength('{"x":1}'));

    // 缺失 outputTokens 不注入字段；显式 0 保留；异常 cached > input 钳制为 1.0
    const noOut = analyze({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 12 } });
    expect(Object.hasOwn(noOut, 'outputTokens')).toBe(false);
    expect(noOut.prefixCache.hitRate).toBe(1);
    const zeroOut = analyze({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 0 } });
    expect(zeroOut.outputTokens).toBe(0);
  });

  it('tracks toolPrecision (WB tools, exploratory bash search, phase appropriateness, reasoningTokens) and eval-store statistics', async () => {
    const {
      computePassAtK,
      computePassPowK,
      pairedBootstrapCI,
      recordEvalRun,
      queryEvalRuns,
    } = await import('../src/eval-store.js');
    const { renderCommitComparisonMarkdown } = await import('../src/eval-cli.js');

    const lines = [
      { type: 'status', phase: 'turn_start', turn: 1 },
      { type: 'tool_call', callId: 'c1', tool: 'code_symbols', input: { query: 'compose' } },
      { type: 'tool_call', callId: 'c2', tool: 'bash', input: { command: 'grep -rn foo src/' } },
      { type: 'tool_call', callId: 'c3', tool: 'edit', input: { path: 'src/compose.ts' } },
      { type: 'status', phase: 'step_end', turn: 1, usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 300, reasoningTokens: 120 } },
      { type: 'status', phase: 'turn_start', turn: 2 },
      { type: 'tool_call', callId: 'c4', tool: 'bash', input: { command: 'bun test src/compose.test.ts' } },
      { type: 'tool_call', callId: 'c5', tool: 'workspace_diff', input: {} },
      { type: 'tool_call', callId: 'c6', tool: 'note_record', input: { topic: 'active rule' } },
      { type: 'status', phase: 'step_end', turn: 2, usage: { inputTokens: 500, cacheReadTokens: 4500, outputTokens: 200, reasoningTokens: 80 } },
    ]
      .map(e => JSON.stringify(e))
      .join('\n');

    const rep = analyzeTrajectory({ jsonlContent: lines });
    expect(rep.turns).toBe(2);
    expect(rep.outputTokens).toBe(500);
    expect(rep.reasoningTokens).toBe(200);
    expect(rep.uncachedInputTokens).toBe(1500);
    expect(rep.toolPrecision.workbenchToolCalls).toBe(3);
    expect(rep.toolPrecision.bashCalls).toBe(2);
    expect(rep.toolPrecision.bashSearchCalls).toBe(1); // grep counted; bun test NOT counted!
    expect(rep.toolPrecision.phaseAppropriateness.exploreUsedCodeSymbols).toBe(true);
    expect(rep.toolPrecision.phaseAppropriateness.postEditUsedWorkspaceDiff).toBe(true);
    expect(rep.toolPrecision.phaseAppropriateness.closureRecordedNote).toBe(true);
    expect(rep.toolPrecision.phaseAppropriateness.score).toBe(1);

    // Statistical estimators
    expect(computePassAtK([true, false, true], 1)).toBeCloseTo(2 / 3);
    expect(computePassAtK([true, false, true], 2)).toBe(1);
    expect(computePassPowK([true, false, true], 3)).toBeCloseTo(Math.pow(2 / 3, 3));
    const ci = pairedBootstrapCI([-10, -8, -12, -9], 500, 7);
    expect(ci.mean).toBeCloseTo(-9.75);
    expect(ci.ciHigh).toBeLessThan(0);

    // SQLite eval-history persistence & cross-commit comparison
    const tmpDb = join(mkdtempSync(join(tmpdir(), 'dsh-eval-store-')), 'history.sqlite');
    try {
      recordEvalRun({ gitSha: 'aaa1111', suite: 'ab', taskId: 'be-hono', arm: 'treatment', passed: true, smokePassed: true, durationMs: 160000, totalToolCalls: 88, wbToolCalls: 0, bashSearchCalls: 40, outputTokens: 20188, uncachedInputTokens: 96452, phaseScore: 0 }, tmpDb);
      recordEvalRun({ gitSha: 'bbb2222', suite: 'ab', taskId: 'be-hono', arm: 'treatment', passed: true, smokePassed: true, durationMs: 110000, totalToolCalls: 32, wbToolCalls: 4, bashSearchCalls: 3, outputTokens: 11500, uncachedInputTokens: 48000, phaseScore: 1 }, tmpDb);
      const stored = queryEvalRuns({ gitSha: 'bbb2222' }, tmpDb);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.wb_tool_calls).toBe(4);
      const cmp = renderCommitComparisonMarkdown('aaa1111', 'bbb2222', 'ab', 'treatment', tmpDb);
      expect(cmp).toContain('Total Tool Calls');
      expect(cmp).toContain('-56.0');
    } finally {
      rmSync(dirname(tmpDb), { recursive: true, force: true });
    }
  });
});
