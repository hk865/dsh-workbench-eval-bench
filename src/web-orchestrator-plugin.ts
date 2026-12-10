/**
 * Real `dsh --profile web` Multi-Agent Orchestration Eval Driver (Cordis Plugin).
 *
 * Loaded via `--patch` alongside `dsh-workbench/cordis.patch.yml` and a route overlay
 * inside a genuine `dsh --profile web` host. Drives the full 6-step `dsh-workbench` pipeline:
 *   1. Advisor (`advisor-*` via sessionController) -> `epic_plan(propose)` Epic DAG
 *   2. Confirm & Concurrent Worktree Dispatch (`rolesEpic.confirmAndDispatch`, `isolationMode: 'worktree'`)
 *      -> wave-by-wave parallel `worker-*` execution, `handleNodeOutcome` worktree merge & reconciliation
 *   3. Deterministic `QualityGateService.evaluatePrePrGate` (+ bounded Worker rework on failure)
 *   4. Independent Blind `Reviewer` (`reviewer-*`, 4-layer `.workbench/` isolation)
 *   5. `Scribe` stage closure (`scribe-*`, fast prompt-guided gardening, bash kept enabled)
 *   6. Real Online Eval Export (`exportEpicEvalBundle`) -> JSON telemetry -> `appExit(0)`
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const name = 'dsh-eval-multiagent-driver';

export interface MultiAgentDriverConfig {
  readonly taskId: string;
  readonly workspaceRoot: string;
  readonly goalPrompt: string;
  readonly smokeCommand: string;
  readonly outJsonPath: string;
  readonly stageTimeoutMs: number;
  readonly scribeTimeoutMs: number;
  readonly maxReworkRounds: number;
}

interface SessionTelemetry {
  sessionId: string;
  role: 'advisor' | 'worker' | 'reviewer' | 'scribe';
  nodeId?: string;
  worktreePath?: string;
  startedAtMs: number;
  durationMs: number;
  timedOut: boolean;
  toolCounts: Record<string, number>;
  totalToolCalls: number;
  workbenchToolCalls: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  finalText: string;
  error?: string;
}

const WB_TOOLS = new Set([
  'code_symbols',
  'workspace_diff',
  'graph_look',
  'graph_find',
  'note_record',
  'graph_lint',
  'graph_maintain',
  'epic_plan',
]);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitForService<T>(
  ctx: { get?: (k: string) => unknown },
  key: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const svc = ctx.get?.(key);
    if (svc !== undefined && svc !== null) return svc as T;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for Cordis service "${key}"`);
}

export function apply(ctx: any): void {
  const cfgPath = process.env.DSH_MULTIAGENT_EVAL_CONFIG;
  if (!cfgPath) return;

  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as MultiAgentDriverConfig;
  const workspaceRoot = resolve(cfg.workspaceRoot);

  // Track per-session tool calls, token usage, and final assistant text from live DSH `session/event`.
  const telemetryBySession = new Map<string, SessionTelemetry>();
  const ensureTel = (
    sessionId: string,
    role: SessionTelemetry['role'],
    extra?: { nodeId?: string; worktreePath?: string },
  ): SessionTelemetry => {
    let rec = telemetryBySession.get(sessionId);
    if (!rec) {
      rec = {
        sessionId,
        role,
        ...(extra?.nodeId ? { nodeId: extra.nodeId } : {}),
        ...(extra?.worktreePath ? { worktreePath: extra.worktreePath } : {}),
        startedAtMs: Date.now(),
        durationMs: 0,
        timedOut: false,
        toolCounts: {},
        totalToolCalls: 0,
        workbenchToolCalls: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        finalText: '',
      };
      telemetryBySession.set(sessionId, rec);
    } else if (extra) {
      if (extra.nodeId) rec.nodeId = extra.nodeId;
      if (extra.worktreePath) rec.worktreePath = extra.worktreePath;
    }
    return rec;
  };

  const inferRole = (sid: string): SessionTelemetry['role'] => {
    if (sid.startsWith('advisor-')) return 'advisor';
    if (sid.startsWith('reviewer-')) return 'reviewer';
    if (sid.startsWith('scribe-')) return 'scribe';
    return 'worker';
  };

  const offEvents = ctx.on('session/event', (session: any, event: any) => {
    const sid = typeof session?.id === 'string' ? session.id : '';
    if (!sid) return;
    const tel = ensureTel(sid, inferRole(sid));
    if (event?.type === 'tool/call') {
      const toolName = typeof event?.data?.name === 'string' ? event.data.name : 'unknown';
      tel.toolCounts[toolName] = (tel.toolCounts[toolName] ?? 0) + 1;
      tel.totalToolCalls += 1;
      if (WB_TOOLS.has(toolName)) tel.workbenchToolCalls += 1;
      process.stderr.write(`[multiagent-eval] [${sid}] tool/call ${toolName} ${String(event?.data?.arguments ?? '').slice(0, 140)}\n`);
    } else if (event?.type === 'tool/result') {
      const msg = event?.data?.message;
      if (msg?.isError === true) {
        process.stderr.write(`[multiagent-eval] [${sid}] tool/result ERROR: ${JSON.stringify(msg?.content ?? '').slice(0, 240)}\n`);
      }
    } else if (event?.type === 'assistant/message') {
      const u = event?.data?.usage;
      if (u && typeof u === 'object') {
        tel.uncachedInputTokens += Number(u.inputTokens ?? 0);
        tel.cacheReadTokens += Number(u.cacheReadTokens ?? 0);
        tel.cacheWriteTokens += Number(u.cacheWriteTokens ?? 0);
        tel.outputTokens += Number(u.outputTokens ?? 0);
      }
      const blocks = event?.data?.message?.content;
      if (Array.isArray(blocks)) {
        const texts = blocks
          .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
          .map((b: any) => b.text);
        if (texts.length > 0) tel.finalText = texts.join('\n');
      }
    } else if (event?.type === 'turn/end' && event?.data?.reason?.kind === 'error') {
      tel.error = String(event?.data?.reason?.error?.message ?? 'turn_error');
    }
  });

  const runPipeline = async (): Promise<void> => {
    const log = (msg: string) => process.stderr.write(`[multiagent-eval] ${msg}\n`);
    const appExit = await waitForService<(code: number) => void>(ctx, 'appExit', 20_000);
    const tPipelineStart = Date.now();
    let exitCode = 0;

    const result: Record<string, unknown> = {
      taskId: cfg.taskId,
      workspaceRoot,
      startedAt: new Date().toISOString(),
      advisor: null,
      epic: null,
      waves: [],
      worktreesUsed: 0,
      collisions: [],
      qualityGate: null,
      reworkRounds: 0,
      reviewer: null,
      scribe: null,
      onlineEvalBundle: null,
      sessions: [],
      fatalError: null,
    };

    try {
      await ctx.get?.('loader')?.await?.();
      const sessionController = await waitForService<any>(ctx, 'sessionController', 25_000);
      const agents = await waitForService<any>(ctx, 'agents', 25_000);
      const rolesEpic = await waitForService<any>(ctx, 'rolesEpic', 25_000);
      const qualityGate = await waitForService<any>(ctx, 'qualityGate', 25_000);
      const workbenchGraph = ctx.get?.('workbenchGraph');
      const codeAnalysis = ctx.get?.('codeAnalysis');

      const findAgent = (sessionId: string): any => {
        const list = typeof agents.list === 'function' ? agents.list() : [];
        return list.find((a: any) => a?.id === sessionId || a?.session?.id === sessionId);
      };

      const waitAgentDone = async (sessionId: string, timeoutMs: number): Promise<SessionTelemetry> => {
        const tel = ensureTel(sessionId, inferRole(sessionId));
        const deadline = Date.now() + timeoutMs;
        // Wait until the agent registers and finishes at least one step/turn or becomes idle after prompt
        let agent = findAgent(sessionId);
        while (!agent && Date.now() < deadline) {
          await sleep(100);
          agent = findAgent(sessionId);
        }
        if (!agent) {
          tel.error = `Agent ${sessionId} not found in agents registry`;
          tel.durationMs = Date.now() - tel.startedAtMs;
          return tel;
        }
        // Small grace so prompt enters running state before checking whenIdle()
        await sleep(300);
        const remaining = Math.max(1000, deadline - Date.now());
        const outcome = await Promise.race([
          agent.whenIdle().then(() => 'idle' as const),
          sleep(remaining).then(() => 'timeout' as const),
        ]);
        if (outcome === 'timeout') {
          tel.timedOut = true;
          try {
            await sessionController.abort?.({ sessionId });
          } catch {
            // best effort abort
          }
          await Promise.race([agent.whenIdle().catch(() => undefined), sleep(3000)]);
        }
        tel.durationMs = Date.now() - tel.startedAtMs;
        return tel;
      };

      const runRoleSession = async (
        role: SessionTelemetry['role'],
        cwd: string,
        prompt: string,
        timeoutMs: number,
        suffix?: string,
      ): Promise<SessionTelemetry> => {
        const sessionId = `${role}-${suffix ?? randomUUID().slice(0, 8)}`;
        const tel = ensureTel(sessionId, role);
        tel.startedAtMs = Date.now();
        log(`Creating ${role} session ${sessionId} in ${cwd}`);
        await sessionController.create({ cwd, sessionId });
        const createdAgent = findAgent(sessionId);
        const toolNames = typeof createdAgent?.ctx?.tools?.list === 'function'
          ? createdAgent.ctx.tools.list().map((t: any) => t?.name ?? String(t))
          : [];
        log(`Session ${sessionId} registered tools (${toolNames.length}): ${toolNames.join(', ')}`);
        await sessionController.prompt(
          {
            requestId: `req_${randomUUID().slice(0, 12)}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: prompt }],
          },
          new AbortController().signal,
        );
        return waitAgentDone(sessionId, timeoutMs);
      };

      // -----------------------------------------------------------------
      // PHASE 1: Advisor decomposes Long-Horizon Ambiguous Goal into Epic DAG
      // -----------------------------------------------------------------
      log('Phase 1: Launching Advisor session...');
      const advisorPrompt = [
        'You are the Workbench Advisor (`advisor-*`) responsible for decomposing a long-horizon engineering goal into an executable multi-node Epic DAG.',
        'Instructions (keep exploration concise: target <= 8 tool calls total):',
        '1. Explore the repository structure and existing `.workbench/` architecture using `graph_look`, `code_symbols`, and `read` (do NOT edit any source files, do NOT run `cordis_inspect`!).',
        '2. Identify independent modules that can be implemented concurrently in isolated git worktrees without touching overlapping files (for example: `inventory` and `shipping` or `store` in parallel Wave 1, then `orders` / `gateway` integration depending on Wave 1 in Wave 2).',
        '3. You MUST call the `epic_plan` tool with `action: "propose"`, `title`, `objective`, `nodes`, and `contracts` to create the Epic DAG in `plan_only` mode:',
        '   - Each node in `nodes`: `{ id, title, description, module_id, claim_paths: [...], depends_on: [...] }` (ensure parallel nodes have strictly non-overlapping `claim_paths` and `module_id`!).',
        '   - Each contract in `contracts`: `{ id, module_id, summary, paths: [...] }` defining exact method signatures, return/error contracts (including whether failures return `{ status: "failed" | "compensated" }` vs throw!), and invariants.',
        '4. Immediately after `epic_plan(propose)` returns `{ status: "ok" }` (or epicId), STOP and reply with a brief summary of the DAG and epicId.',
        '',
        '=== LONG-HORIZON GOAL ===',
        cfg.goalPrompt,
      ].join('\n');

      const advisorTel = await runRoleSession('advisor', workspaceRoot, advisorPrompt, cfg.stageTimeoutMs, 'plan');
      result.advisor = {
        sessionId: advisorTel.sessionId,
        durationMs: advisorTel.durationMs,
        totalToolCalls: advisorTel.totalToolCalls,
        workbenchToolCalls: advisorTel.workbenchToolCalls,
        calledEpicPlan: (advisorTel.toolCounts['epic_plan'] ?? 0) > 0,
        timedOut: advisorTel.timedOut,
      };
      log(`Phase 1 complete: epic_plan calls=${advisorTel.toolCounts['epic_plan'] ?? 0}, totalTools=${advisorTel.totalToolCalls}`);

      const allEpics = rolesEpic.listEpics();
      const epic = allEpics[allEpics.length - 1];
      if (!epic) {
        throw new Error('Advisor did not create an Epic via epic_plan(propose)');
      }

      // Record any OverlayCollisionEvent emitted during concurrent execution
      const collisions: unknown[] = [];
      const offDisp = rolesEpic.dispatcher.onEvent?.((ev: any) => {
        if (ev?.type === 'overlay_collision') collisions.push(ev);
      });

      // -----------------------------------------------------------------
      // PHASE 2: Confirm Epic & Run Real Concurrent Worktree Workers wave-by-wave
      // -----------------------------------------------------------------
      log(`Phase 2: Confirming & dispatching Epic ${epic.id} (${epic.nodes.length} nodes) in worktree mode...`);
      rolesEpic.confirmEpic(epic.id);
      const firstDispatch = await rolesEpic.dispatcher.dispatchRunnable(epic.id, {
        workspaceRoot,
        isolationMode: 'worktree',
      });
      let pendingDispatched: any[] = firstDispatch.launched ?? [];
      let waveIndex = 0;
      const waves: unknown[] = [];
      let worktreesUsed = 0;

      while (pendingDispatched.length > 0 && waveIndex < 8) {
        waveIndex += 1;
        log(`Wave ${waveIndex}: ${pendingDispatched.length} concurrent worker(s): ${pendingDispatched.map((d: any) => `${d.nodeId}(${d.sessionId}, wt=${d.worktreePath ?? 'none'})`).join(', ')}`);
        const waveRecords: unknown[] = [];
        for (const d of pendingDispatched) {
          if (d.worktreePath) worktreesUsed += 1;
          if (d.sessionId) ensureTel(d.sessionId, 'worker', { nodeId: d.nodeId, worktreePath: d.worktreePath });
        }

        // Wait for ALL concurrent Workers in this wave in parallel!
        const waveTels = await Promise.all(
          pendingDispatched.map((d: any) => waitAgentDone(d.sessionId, cfg.stageTimeoutMs)),
        );

        let nextDispatched: any[] = [];
        for (let i = 0; i < pendingDispatched.length; i += 1) {
          const d = pendingDispatched[i]!;
          const tel = waveTels[i]!;
          log(`Settling wave ${waveIndex} node ${d.nodeId} (runId=${d.runId}, timedOut=${tel.timedOut}, tools=${tel.totalToolCalls}, wb=${tel.workbenchToolCalls})`);
          const settled = await rolesEpic.dispatcher.handleNodeOutcome(epic.id, d.nodeId, d.runId, {
            outcome: tel.timedOut ? 'failed' : 'passed',
            workspaceRoot,
            summary: tel.finalText.slice(0, 400),
          });
          waveRecords.push({
            nodeId: d.nodeId,
            sessionId: d.sessionId,
            worktreePath: d.worktreePath ?? null,
            branchName: d.branchName ?? null,
            durationMs: tel.durationMs,
            totalToolCalls: tel.totalToolCalls,
            workbenchToolCalls: tel.workbenchToolCalls,
            timedOut: tel.timedOut,
          });
          if (settled.dispatchedNext?.launched?.length) {
            nextDispatched.push(...settled.dispatchedNext.launched);
          }
        }
        waves.push({ wave: waveIndex, parallelCount: pendingDispatched.length, nodes: waveRecords });
        if (nextDispatched.length === 0) {
          const more = await rolesEpic.dispatcher.dispatchRunnable(epic.id, {
            workspaceRoot,
            isolationMode: 'worktree',
          });
          if (more?.launched?.length) nextDispatched.push(...more.launched);
        }
        // Deduplicate any next wave dispatches by runId
        const seenRun = new Set<string>();
        pendingDispatched = nextDispatched.filter((d) => {
          if (!d?.runId || seenRun.has(d.runId)) return false;
          seenRun.add(d.runId);
          return true;
        });
      }
      if (typeof offDisp === 'function') offDisp();

      const updatedEpic = rolesEpic.getEpic(epic.id) ?? epic;
      result.epic = {
        id: updatedEpic.id,
        title: updatedEpic.title,
        status: updatedEpic.status,
        nodeCount: updatedEpic.nodes.length,
        nodes: updatedEpic.nodes.map((n: any) => ({
          id: n.id,
          title: n.title,
          moduleId: n.moduleId ?? null,
          dependsOn: n.dependsOn ?? [],
          claimPaths: n.claimPaths ?? [],
          status: n.status,
        })),
      };
      result.waves = waves;
      result.worktreesUsed = worktreesUsed;
      result.collisions = collisions;

      // -----------------------------------------------------------------
      // PHASE 3: Real Pre-PR QualityGate (+ bounded Worker rework if needed)
      // -----------------------------------------------------------------
      log('Phase 3: Running real QualityGateService.evaluatePrePrGate...');
      let gateRes = await qualityGate.evaluatePrePrGate({
        ticketId: epic.id,
        workspaceRoot,
        commands: [cfg.smokeCommand],
        runFormalDiff: true,
        runDuplicateCheck: true,
        repoKey: workspaceRoot,
        epicId: epic.id,
      });
      let reworkRounds = 0;
      while (gateRes.verdict !== 'pass' && reworkRounds < cfg.maxReworkRounds) {
        reworkRounds += 1;
        log(`QualityGate verdict=${gateRes.verdict}; launching rework worker round ${reworkRounds}...`);
        const reworkPrompt = [
          `QualityGate failed (verdict: ${gateRes.verdict}, attempt: ${gateRes.attempt}).`,
          'Fix the root cause in the workspace while preserving all `.workbench/` module boundaries and contracts, then verify with the smoke command.',
          'Raw gate feedback:',
          String(gateRes.feedback ?? JSON.stringify(gateRes.outcomes ?? [])).slice(0, 4000),
        ].join('\n');
        await runRoleSession('worker', workspaceRoot, reworkPrompt, cfg.stageTimeoutMs, `rework-${reworkRounds}`);
        gateRes = await qualityGate.evaluatePrePrGate({
          ticketId: epic.id,
          workspaceRoot,
          commands: [cfg.smokeCommand],
          runFormalDiff: true,
          runDuplicateCheck: true,
          repoKey: workspaceRoot,
          epicId: epic.id,
        });
      }
      result.reworkRounds = reworkRounds;
      result.qualityGate = {
        verdict: gateRes.verdict,
        attempt: gateRes.attempt,
        outcomes: gateRes.outcomes,
        k3Effects: gateRes.k3Effects,
      };
      log(`Phase 3 complete: QualityGate verdict=${gateRes.verdict} after ${reworkRounds} rework round(s)`);

      // -----------------------------------------------------------------
      // PHASE 4: Independent Blind Reviewer (`reviewer-*`, 4-layer isolation)
      // -----------------------------------------------------------------
      log('Phase 4: Launching independent blind Reviewer session...');
      const reviewerPrompt = [
        'You are the independent Workbench Code Reviewer (`reviewer-*`).',
        'Inspect the workspace changes strictly from real source code, `workspace_diff`, `code_symbols`, and running tests (do NOT rely on `.workbench/`).',
        'Check for concurrency bugs, missing saga/rollback compensation, boundary violations, unhandled rejections, or edge-case defects against the user goal:',
        cfg.goalPrompt,
        '',
        'Keep your review concise and evidence-backed. End your response with a single line: `REVIEW_VERDICT: PASS` or `REVIEW_VERDICT: NEEDS_FIX` (followed by exact concrete defects if NEEDS_FIX).',
      ].join('\n');
      const reviewerTel = await runRoleSession('reviewer', workspaceRoot, reviewerPrompt, 180_000, 'blind');
      const reviewerVerdict = /REVIEW_VERDICT:\s*NEEDS_FIX/i.test(reviewerTel.finalText) ? 'NEEDS_FIX' : 'PASS';
      const reviewerCalledGraphTools =
        (reviewerTel.toolCounts['graph_look'] ?? 0)
        + (reviewerTel.toolCounts['graph_find'] ?? 0)
        + (reviewerTel.toolCounts['note_record'] ?? 0);

      // If blind Reviewer caught a real defect, run 1 targeted fix Worker and re-run QualityGate!
      let postReviewFix = false;
      if (reviewerVerdict === 'NEEDS_FIX') {
        postReviewFix = true;
        log('Blind Reviewer reported NEEDS_FIX; launching 1 targeted fix Worker...');
        const fixPrompt = [
          'An independent blind code reviewer identified concrete defects in the current implementation.',
          'Fix every valid defect cleanly without breaking existing boundaries, and verify with tests.',
          '',
          '=== BLIND REVIEWER REPORT ===',
          reviewerTel.finalText.slice(0, 4000),
        ].join('\n');
        await runRoleSession('worker', workspaceRoot, fixPrompt, cfg.stageTimeoutMs, 'review-fix');
        gateRes = await qualityGate.evaluatePrePrGate({
          ticketId: epic.id,
          workspaceRoot,
          commands: [cfg.smokeCommand],
          runFormalDiff: true,
          runDuplicateCheck: true,
          repoKey: workspaceRoot,
          epicId: epic.id,
        });
        result.qualityGate = {
          verdict: gateRes.verdict,
          attempt: gateRes.attempt,
          outcomes: gateRes.outcomes,
          k3Effects: gateRes.k3Effects,
        };
      }
      result.reviewer = {
        sessionId: reviewerTel.sessionId,
        durationMs: reviewerTel.durationMs,
        verdict: reviewerVerdict,
        postReviewFixTriggered: postReviewFix,
        totalToolCalls: reviewerTel.totalToolCalls,
        workbenchCodeTools: (reviewerTel.toolCounts['code_symbols'] ?? 0) + (reviewerTel.toolCounts['workspace_diff'] ?? 0),
        graphToolsCalled: reviewerCalledGraphTools, // MUST be 0 (4-layer blind isolation!)
        summary: reviewerTel.finalText.slice(0, 1200),
      };
      log(`Phase 4 complete: Reviewer verdict=${reviewerVerdict}, graphToolsCalled=${reviewerCalledGraphTools}`);

      // -----------------------------------------------------------------
      // PHASE 5: Scribe Stage Closure (`scribe-*`, fast prompt-guided gardening)
      // -----------------------------------------------------------------
      log('Phase 5: Launching Scribe stage-closure session...');
      const scribePrompt = [
        'You are the Workbench Scribe (`scribe-*`) performing FAST stage-closure gardening after Epic completion.',
        'Do NOT edit application source files.',
        'SPEED BUDGET: Target <= 6 tool calls and <= 30 seconds. Do NOT run test suites or exploratory bash loops.',
        '1. Call `workspace_diff` and `graph_find` to check changed files and existing `.workbench/` notes.',
        '2. Call `note_record` to record a concise `kind: "decision"` (`trust_state: "verified"`, `updated_by: "scribe"`, accurate `basis_paths`) summarizing the verified architecture & invariants.',
        '3. Optionally call `graph_lint` once if needed, then STOP immediately with a 2-line summary.',
      ].join('\n');
      const scribeTel = await runRoleSession('scribe', workspaceRoot, scribePrompt, cfg.scribeTimeoutMs, 'close');
      result.scribe = {
        sessionId: scribeTel.sessionId,
        durationMs: scribeTel.durationMs,
        timedOut: scribeTel.timedOut,
        totalToolCalls: scribeTel.totalToolCalls,
        workbenchToolCalls: scribeTel.workbenchToolCalls,
        toolCounts: scribeTel.toolCounts,
      };
      log(`Phase 5 complete: Scribe ${scribeTel.durationMs}ms, tools=${scribeTel.totalToolCalls}, wb=${scribeTel.workbenchToolCalls}`);

      // -----------------------------------------------------------------
      // PHASE 6: Real Online Eval Bundle Export (`exportEpicEvalBundle`)
      // -----------------------------------------------------------------
      try {
        const qgDistUrl = pathToFileURL(
          resolve(workspaceRoot, '/home/hyh001/projects/agent-platform/dsh-workbench/packages/quality-gate/dist/index.js'),
        ).href;
        const qgMod = (await import(qgDistUrl)) as {
          exportEpicEvalBundle?: (deps: any, input: any) => Promise<any>;
        };
        if (typeof qgMod.exportEpicEvalBundle === 'function') {
          const bundle = await qgMod.exportEpicEvalBundle(
            { rolesEpic, qualityGate, workbenchGraph, codeAnalysis },
            { epicId: epic.id, workspaceRoot },
          );
          result.onlineEvalBundle = {
            metrics: bundle.metrics,
            skillCandidates: bundle.skillCandidates,
            attemptCount: bundle.attempts?.length ?? 0,
            timelineEventCount: bundle.timeline?.length ?? 0,
          };
          log(`Phase 6 complete: Online Eval exported (firstPassRate=${bundle.metrics?.firstPassRate}, candidates=${bundle.skillCandidates?.length ?? 0})`);
        }
      } catch (evalErr) {
        result.onlineEvalBundle = { error: evalErr instanceof Error ? evalErr.message : String(evalErr) };
      }
    } catch (err) {
      exitCode = 1;
      result.fatalError = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
      log(`FATAL: ${result.fatalError}`);
    } finally {
      if (typeof offEvents === 'function') offEvents();
      result.totalPipelineDurationMs = Date.now() - tPipelineStart;
      result.sessions = [...telemetryBySession.values()];
      writeFileSync(cfg.outJsonPath, JSON.stringify(result, null, 2), 'utf8');
      log(`Wrote telemetry JSON to ${cfg.outJsonPath}; requesting clean appExit(${exitCode})`);
      appExit(exitCode);
    }
  };

  void runPipeline();
}
