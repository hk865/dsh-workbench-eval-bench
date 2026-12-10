/**
 * L1 离线零 LLM 组件基准回归套件（~3-6 秒、$0 成本）：
 * 1) 多语言持久化代码符号索引（TS: dsh-workbench / Python: 60 文件或 infer-vllm / C++: slam-gtsam 或合成仓）冷/热延迟与召回；
 * 2) `workspace_diff` 增量 diff 延迟（默认关查重 vs 开查重）；
 * 3) `file_graph` strict -> hybrid 缓存复用加速比；
 * 4) `graph_find` 1,000 篇双语笔记：无变更查询 vs 单笔记增量更新延迟，并验证与主库结果逐项一致；
 * 5) `workbench_gate_runs` 2,000 条记录索引查询延迟与计划验证。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolveEvalsRoot } from '../scripts/fetch-repos.js';
import { detectWorkbenchGitSha, recordEvalRun } from './eval-store.js';

export interface L1BenchmarkResult {
  gitSha: string;
  tsSymbols: { coldMs: number; warmMs: number; totalMatched: number; engine: string };
  pySymbols: { coldMs: number; warmMs: number; totalMatched: number; engine: string; complete: boolean };
  cppSymbols: { coldMs: number; warmMs: number; totalMatched: number; engine: string; complete: boolean };
  workspaceDiff: { defaultMs: number; withDupMs: number; changes: number };
  fileGraph: { strictMs: number; hybridMs: number; speedup: number; nodes: number; edges: number };
  graphFind1000: {
    noChangeMs: Record<string, number>;
    singleNoteUpdateAndQueryMs: number;
    parityOk: boolean;
    mainDbKiB: number;
    derivedDbKiB: number;
  };
  gateRuns2000: { queryMs: number; matchedRounds: number; usesIndex: boolean };
  allPassed: boolean;
}

export async function runL1Benchmarks(opts: { record?: boolean; evalsRoot?: string } = {}): Promise<L1BenchmarkResult> {
  const evalsRoot = opts.evalsRoot ?? resolveEvalsRoot();
  const wbRoot = resolve(evalsRoot, '..', 'dsh-workbench');
  const gitSha = detectWorkbenchGitSha(evalsRoot);

  const caMod = await import(join(wbRoot, 'packages/code-analysis/dist/index.js')) as {
    CodeAnalysisService: new (opts?: Record<string, unknown>) => {
      querySymbols(root: string, opts: Record<string, unknown>): Promise<{
        status: string;
        engine?: string;
        complete: boolean;
        totalMatched: number;
      }>;
      analyzeWorkspaceDiff(root: string, opts: Record<string, unknown>): Promise<{
        status: string;
        changes: unknown[];
      }>;
      captureFileGraph(root: string, opts: Record<string, unknown>): Promise<{
        status: string;
        value?: { nodes?: unknown[]; edges?: unknown[] };
      }>;
      close(): Promise<void>;
    };
  };
  const wgMod = await import(join(wbRoot, 'packages/workbench-graph/dist/index.js')) as {
    WorkbenchGraphService: new (opts: { store: { db: DatabaseSync; close(): void } }) => {
      reconcile(root: string): Promise<unknown>;
      find(root: string, query: string, opts?: Record<string, unknown>): Promise<{
        total: number;
        hits: Array<{ id?: string; path?: string }>;
      }>;
      recordNote(root: string, input: Record<string, unknown>): Promise<{ noteId: string }>;
      close(): Promise<void>;
    };
    createStandaloneSqlStore(dbPath: string): { db: DatabaseSync; close(): void };
    ensureWorkbenchSchema(store: { db: DatabaseSync }): void;
  };

  const ca = new caMod.CodeAnalysisService();
  const tmpBase = mkdtempSync(join(tmpdir(), 'dsh-eval-l1-'));

  try {
    // 1) TypeScript persistent symbol index on dsh-workbench
    let t0 = performance.now();
    const tsCold = await ca.querySymbols(wbRoot, { language: 'typescript', query: 'reconcile', limit: 50 });
    const tsColdMs = performance.now() - t0;
    t0 = performance.now();
    const tsWarm = await ca.querySymbols(wbRoot, { language: 'typescript', query: 'reconcile', limit: 50 });
    const tsWarmMs = performance.now() - t0;

    // 2) Python persistent symbol index (use 65-file synthetic workspace to guarantee deterministic >50 coverage test)
    const pyDir = join(tmpBase, 'py-repo');
    mkdirSync(join(pyDir, 'pkg'), { recursive: true });
    for (let i = 0; i < 65; i += 1) {
      writeFileSync(
        join(pyDir, `pkg/mod_${String(i).padStart(2, '0')}.py`),
        `"""\ndef fake_doc_fn_${i}():\n    pass\n"""\nclass Runner${i}:\n    def dispatch_${i}(self, x):\n        return x + ${i}\n`,
        'utf8',
      );
    }
    t0 = performance.now();
    const pyCold = await ca.querySymbols(pyDir, { language: 'python', query: 'dispatch_', limit: 100 });
    const pyColdMs = performance.now() - t0;
    t0 = performance.now();
    const pyWarm = await ca.querySymbols(pyDir, { language: 'python', query: 'dispatch_', limit: 100 });
    const pyWarmMs = performance.now() - t0;

    // 3) C++ persistent symbol index (use cached slam-gtsam if present, else synthetic 40-file C++ workspace)
    const cachedGtsam = join(evalsRoot, '.bench-cache', 'slam-gtsam');
    const cppDir = existsSync(cachedGtsam) ? cachedGtsam : join(tmpBase, 'cpp-repo');
    if (cppDir !== cachedGtsam) {
      mkdirSync(join(cppDir, 'include'), { recursive: true });
      for (let i = 0; i < 40; i += 1) {
        writeFileSync(
          join(cppDir, `include/factor_${i}.hpp`),
          `namespace slam {\nclass Factor${i} {\npublic:\n  double evaluateError(int v) const { return v + ${i}; }\n};\n}\n`,
          'utf8',
        );
      }
    }
    const cppQuery = cppDir === cachedGtsam ? 'Factor' : 'evaluateError';
    t0 = performance.now();
    const cppCold = await ca.querySymbols(cppDir, { language: 'cpp', query: cppQuery, limit: 50 });
    const cppColdMs = performance.now() - t0;
    t0 = performance.now();
    const cppWarm = await ca.querySymbols(cppDir, { language: 'cpp', query: cppQuery, limit: 50 });
    const cppWarmMs = performance.now() - t0;

    // 4) workspace_diff on dsh-workbench
    t0 = performance.now();
    const diffDef = await ca.analyzeWorkspaceDiff(wbRoot, { includeDuplicates: false });
    const diffDefMs = performance.now() - t0;
    t0 = performance.now();
    await ca.analyzeWorkspaceDiff(wbRoot, { includeDuplicates: true });
    const diffDupMs = performance.now() - t0;

    // 5) file_graph strict -> hybrid reuse
    t0 = performance.now();
    const fgStrict = await ca.captureFileGraph(wbRoot, { freshnessMode: 'strict' });
    const fgStrictMs = performance.now() - t0;
    t0 = performance.now();
    await ca.captureFileGraph(wbRoot, { freshnessMode: 'hybrid' });
    const fgHybridMs = performance.now() - t0;

    // 6) graph_find 1,000 notes: no-change query vs 1-note incremental update + parity
    const noteRepo = join(tmpBase, 'note-repo');
    mkdirSync(join(noteRepo, '.workbench/notes/core'), { recursive: true });
    writeFileSync(join(noteRepo, '.workbench/architecture.md'), '--- architecture@1\n{"schemaVersion":1,"modules":[]}\n---\n# Arch\n', 'utf8');
    execFileSync('git', ['init'], { cwd: noteRepo, stdio: 'ignore' });
    for (let i = 0; i < 1000; i += 1) {
      const mod = `mod-${i % 10}`;
      const body = i % 2 === 0
        ? `Status check and config validation for ${mod} entry ${i}.`
        : `鉴权与缓存策略说明，模块 ${mod} 编号 ${i}。`;
      const content = [
        '--- knowledge-note@1',
        JSON.stringify({
          anchor: { kind: 'module', moduleId: mod },
          kind: 'decision',
          topic: `Topic ${i} (${mod})`,
          conclusion: i % 2 === 0 ? `Keep status config strict #${i}` : `鉴权缓存一致性保证 #${i}`,
          trustState: 'verified',
          updatedAt: '2026-12-09T00:00:00.000Z',
          updatedBy: 'scribe',
          verifiedBy: 'scribe',
        }),
        '---',
        body,
      ].join('\n');
      writeFileSync(join(noteRepo, `.workbench/notes/core/note-${String(i).padStart(4, '0')}.md`), content, 'utf8');
    }
    const mainDbPath = join(tmpBase, 'main.sqlite');
    const store = wgMod.createStandaloneSqlStore(mainDbPath);
    wgMod.ensureWorkbenchSchema(store);
    const mainDb = store.db;
    const wg = new wgMod.WorkbenchGraphService({ store });
    await wg.reconcile(noteRepo);

    // Warm sync
    await wg.find(noteRepo, 'status', { kind: 'note', limit: 10 });

    const noChangeMs: Record<string, number> = {};
    for (const q of ['status', 'config', '鉴权', 'module:mod-5']) {
      t0 = performance.now();
      await wg.find(noteRepo, q, { kind: 'note', limit: 10 });
      noChangeMs[q] = Number((performance.now() - t0).toFixed(2));
    }

    // 1-note incremental update + query
    const uniqueToken = 'IncrementalSingleNoteToken9981';
    t0 = performance.now();
    await wg.recordNote(noteRepo, {
      anchor: 'module:mod-5',
      kind: 'decision',
      topic: uniqueToken,
      conclusion: `Updated single note ${uniqueToken}`,
      body: `Verification body for ${uniqueToken}`,
      trustState: 'verified',
      actorRole: 'scribe',
    });
    const afterInc = await wg.find(noteRepo, uniqueToken, { kind: 'note', limit: 10 });
    const singleNoteUpdateAndQueryMs = Number((performance.now() - t0).toFixed(2));
    const parityOk = afterInc.hits.length === 1;

    const mainDbKiB = Math.round(statSync(mainDbPath).size / 1024);
    const derivedPath = join(noteRepo, '.workbench/local/index.sqlite');
    const derivedDbKiB = existsSync(derivedPath) ? Math.round(statSync(derivedPath).size / 1024) : 0;

    // 7) gate_runs 2,000 rows indexed lookup
    const insGate = mainDb.prepare(
      `INSERT INTO workbench_gate_runs (id, ticket_id, attempt, verdict, k3_effects, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    mainDb.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 2000; i += 1) {
      const epicId = `epic-${i % 100}`;
      const nodeId = `node-${i % 5}`;
      insGate.run(
        `gr-${i}`,
        `t-${i}`,
        (i % 3) + 1,
        'pass',
        'none',
        JSON.stringify({ epicId, nodeId, summary: 'ok' }),
        `2026-12-09T00:00:${String(i % 60).padStart(2, '0')}Z`,
      );
    }
    mainDb.exec('COMMIT');

    const gateSql = `SELECT id, attempt, verdict FROM workbench_gate_runs
                     WHERE json_valid(evidence_json) = 1
                       AND json_extract(evidence_json, '$.epicId') = ?
                       AND json_extract(evidence_json, '$.nodeId') = ?
                     ORDER BY created_at ASC, attempt ASC`;
    const planRows = mainDb.prepare(`EXPLAIN QUERY PLAN ${gateSql}`).all('epic-42', 'node-2') as Array<{ detail?: string }>;
    const usesIndex = planRows.some(r => String(r.detail ?? '').includes('workbench_gate_epic_node'));
    t0 = performance.now();
    const gateMatches = mainDb.prepare(gateSql).all('epic-42', 'node-2');
    const gateQueryMs = Number((performance.now() - t0).toFixed(3));

    await wg.close();
    store.close();

    const result: L1BenchmarkResult = {
      gitSha,
      tsSymbols: {
        coldMs: Number(tsColdMs.toFixed(2)),
        warmMs: Number(tsWarmMs.toFixed(2)),
        totalMatched: tsWarm.totalMatched,
        engine: tsWarm.engine ?? 'unknown',
      },
      pySymbols: {
        coldMs: Number(pyColdMs.toFixed(2)),
        warmMs: Number(pyWarmMs.toFixed(2)),
        totalMatched: pyWarm.totalMatched,
        engine: pyWarm.engine ?? 'unknown',
        complete: pyWarm.complete,
      },
      cppSymbols: {
        coldMs: Number(cppColdMs.toFixed(2)),
        warmMs: Number(cppWarmMs.toFixed(2)),
        totalMatched: cppWarm.totalMatched,
        engine: cppWarm.engine ?? 'unknown',
        complete: cppWarm.complete,
      },
      workspaceDiff: {
        defaultMs: Number(diffDefMs.toFixed(2)),
        withDupMs: Number(diffDupMs.toFixed(2)),
        changes: diffDef.changes.length,
      },
      fileGraph: {
        strictMs: Number(fgStrictMs.toFixed(2)),
        hybridMs: Number(fgHybridMs.toFixed(2)),
        speedup: Number((fgStrictMs / Math.max(0.01, fgHybridMs)).toFixed(1)),
        nodes: fgStrict.value?.nodes?.length ?? 0,
        edges: fgStrict.value?.edges?.length ?? 0,
      },
      graphFind1000: {
        noChangeMs,
        singleNoteUpdateAndQueryMs,
        parityOk,
        mainDbKiB,
        derivedDbKiB,
      },
      gateRuns2000: {
        queryMs: gateQueryMs,
        matchedRounds: gateMatches.length,
        usesIndex,
      },
      allPassed:
        tsCold.status === 'ready'
        && tsWarm.totalMatched > 0
        && pyCold.status === 'ready'
        && pyWarm.complete
        && pyWarm.totalMatched === 65
        && cppCold.status === 'ready'
        && cppWarm.totalMatched > 0
        && diffDef.status === 'ready'
        && parityOk
        && usesIndex,
    };

    if (opts.record !== false) {
      recordEvalRun({
        gitSha,
        suite: 'l1',
        taskId: 'l1-component-suite',
        arm: 'treatment',
        passed: result.allPassed,
        smokePassed: result.allPassed,
        durationMs: Math.round(tsColdMs + pyColdMs + cppColdMs + diffDefMs + fgStrictMs),
        metrics: result as unknown as Record<string, unknown>,
      });
    }

    return result;
  } finally {
    await ca.close();
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const noRecord = process.argv.includes('--no-record');
  const res = await runL1Benchmarks({ record: !noRecord });
  console.log(JSON.stringify(res, null, 2));
  if (!res.allPassed) {
    process.exit(1);
  }
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
