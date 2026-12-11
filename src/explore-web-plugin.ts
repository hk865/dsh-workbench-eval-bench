import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { analyzeTrajectory } from './trajectory-analyzer.js';
import { redactSecrets } from './route-selector.js';
import { waitForService } from './web-orchestrator-plugin.js';
import { buildExploreRoundPrompt, classifyExploreOutcome, computeExploreArmSummary, exploreRoundStatus, git, isBetterMetric, parseExploreBenchOutput, restoreExploreInputs, sanitizeExploreMetrics, signExploreSnapshot, strippedEnvironment, verify,
  type Baselines, type BenchScore, type ExploreTask, type Round, type Stage } from './run-explore.js';

export const name = 'dsh-eval-explore-web-driver';

export function resolveExploreNoteAnchor(repoRoot: string, editablePaths: readonly string[]): { anchor: string; basisPaths: string[] } {
  function firstFile(relative: string): string | undefined {
    const path = join(repoRoot, relative);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) return relative;
    if (!stat?.isDirectory()) return undefined;

    for (const child of readdirSync(path).sort()) {
      if (child === '.git') continue;
      const file = firstFile(relative ? `${relative}/${child}` : child);
      if (file !== undefined) return file;
    }
    return undefined;
  }

  for (const entry of editablePaths) {
    if (!entry || isAbsolute(entry)) continue;
    const parts = entry.split(sep).join('/').split('/').filter(part => part && part !== '.');
    if (parts.includes('..') || parts.includes('.git')) continue;
    let parent = repoRoot;
    const validParents = parts.slice(0, -1).every(part => {
      parent = join(parent, part);
      return lstatSync(parent, { throwIfNoEntry: false })?.isDirectory();
    });
    if (!validParents) continue;
    const file = firstFile(parts.join('/'));
    if (file !== undefined) return { anchor: `file:${file}`, basisPaths: [file] };
  }
  return { anchor: 'module:src', basisPaths: [] };
}

export interface ExploreWebDriverConfig {
  task: ExploreTask;
  repoRoot: string;
  pristineDir: string;
  outJsonPath: string;
  rounds: number;
  stageShiftRound: number;
  startStage: Stage;
  roundTimeoutMs: number;
  benchTimeoutMs: number;
  baselines: Baselines;
  keepWebOpen: boolean;
}

function loadConfig(path: string): ExploreWebDriverConfig {
  const c = JSON.parse(readFileSync(path, 'utf8')) as ExploreWebDriverConfig;
  const integer = (v: number, lo: number, hi: number) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (!c || !c.task || ![c.repoRoot, c.pristineDir, c.outJsonPath].every(p => typeof p === 'string' && isAbsolute(p)) ||
      ![c.task.id, c.task.title, c.task.stage1Goal, c.task.stage2Shift, c.task.referencesFile].every(v => typeof v === 'string' && v.length) ||
      ![c.task.editablePaths, c.task.immutablePaths].every(v => Array.isArray(v) && v.every(p => typeof p === 'string')) ||
      !integer(c.rounds, 1, 50) || !integer(c.stageShiftRound, 0, c.rounds) || ![1, 2].includes(c.startStage) ||
      ![c.roundTimeoutMs, c.benchTimeoutMs].every(v => integer(v, 1, 2147483647)) || typeof c.keepWebOpen !== 'boolean') {
    throw new Error('Invalid explore web configuration');
  }
  parseExploreBenchOutput(JSON.stringify(c.baselines[1]));
  if (c.baselines[2] !== null || c.startStage === 2 || c.stageShiftRound > 0) parseExploreBenchOutput(JSON.stringify(c.baselines[2]));
  return c;
}

// Pin trusted bytes before the first worker can execute code under the host's UID.
function capturePristine(root: string) {
  const dirs: string[] = [], files: { path: string; bytes: Buffer; mode: number }[] = [];
  function visit(relative: string) {
    const path = join(root, relative), stat = lstatSync(path);
    if (stat.isDirectory()) {
      dirs.push(relative);
      for (const child of readdirSync(path)) visit(join(relative, child));
    } else if (stat.isFile()) files.push({ path: relative, bytes: readFileSync(path), mode: stat.mode & 0o777 });
    else throw new Error('Unsupported pristine file: ' + path);
  }
  visit('');
  return (dest: string) => {
    for (const dir of dirs) mkdirSync(join(dest, dir), { recursive: true });
    for (const file of files) writeFileSync(join(dest, file.path), file.bytes, { mode: file.mode, flag: 'wx' });
  };
}

function publish(path: string, payload: Record<string, unknown>, hmacSecret: string) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const signature = signExploreSnapshot(payload, hmacSecret);
  writeFileSync(temp, JSON.stringify({ ...payload, signature }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

async function bounded<T>(work: Promise<T>, ms: number, message: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function runWorker(ctx: any, controller: any, agents: any, sessionId: string, cwd: string, text: string, timeout: number) {
  let turns = 0, uncachedInputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
  let outputTokens: number | null = null, reasoningTokens: number | null = null;
  const startedAt = Date.now();
  let lastActivityAt = startedAt, toolCallsCount = 0, errorStreak = 0;
  let wrapUpSent = false, wrapUpAt = 0, timedOut = false;
  const watchdogActions: string[] = [];
  const abort = new AbortController();
  let diagnostic = '', finalText = '';
  const tools: string[] = [];
  let finish!: () => void;
  const ended = new Promise<void>(resolve => { finish = resolve; });
  const off = ctx.on('session/event', (session: any, event: any) => {
    if (session?.id !== sessionId) return;
    const data = event.data ?? {};
    if (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'assistant/message') lastActivityAt = Date.now();
    if (event.type === 'tool/call') toolCallsCount++;
    if (event.type === 'tool/result') errorStreak = (data.message?.isError ?? data.isError) === true ? errorStreak + 1 : 0;
    if (event.type === 'tool/call' && tools.length < 5000) {
      tools.push(JSON.stringify({ type: event.type, data: { name: data.name, arguments: data.arguments, turn: data.turn, callId: data.callId } }));
    } else if (event.type === 'tool/result' && tools.length < 5000) {
      tools.push(JSON.stringify({ type: event.type, data: { message: { toolCallId: data.message?.toolCallId, isError: data.message?.isError } } }));
    } else if (event.type === 'assistant/message') {
      const u = data.usage;
      if (u) {
        uncachedInputTokens += u.inputTokens ?? 0;
        cacheReadTokens += u.cacheReadTokens ?? 0;
        cacheWriteTokens += u.cacheWriteTokens ?? 0;
        if (typeof u.outputTokens === 'number') outputTokens = (outputTokens ?? 0) + u.outputTokens;
        if (typeof u.reasoningTokens === 'number') reasoningTokens = (reasoningTokens ?? 0) + u.reasoningTokens;
      }
      const blocks = data.message?.content;
      let message = '';
      if (Array.isArray(blocks)) for (const block of blocks) {
        if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text) continue;
        if (message) message += ' ';
        message += block.text.slice(0, 16_384 - message.length);
        if (message.length === 16_384) break;
      }
      if (message) finalText = message;
    } else if (event.type === 'turn/end') {
      turns++;
      if (!abort.signal.aborted && data.reason?.kind !== 'completed') diagnostic = String(data.reason?.error?.message ?? data.reason?.kind ?? 'Unknown turn outcome');
      finish();
    }
  });
  const findAgent = () => agents.list().find((a: any) => a.id === sessionId || a.session?.id === sessionId);
  async function work() {
    await controller.create({ cwd, sessionId });
    abort.signal.throwIfAborted();
    await controller.prompt({ requestId: 'req_' + randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, abort.signal);
    await ended;
    const agent = findAgent();
    if (agent) await agent.whenIdle();
  }
  let stopStagnant!: (reason: Error) => void;
  const stagnant = new Promise<never>((_, reject) => { stopStagnant = reject; });
  const watchdog = setInterval(() => {
    if (abort.signal.aborted) return;
    const now = Date.now(), elapsed = now - startedAt, idleMs = now - lastActivityAt;
    if (!wrapUpSent && (elapsed >= Math.max(30_000, timeout - 90_000) || errorStreak >= 8)) {
      wrapUpSent = true;
      wrapUpAt = now;
      watchdogActions.push('steer:wrap_up');
      void Promise.resolve().then(() => controller.prompt({ requestId: 'wd_' + randomUUID(), sessionId, mode: 'steer',
        content: [{ type: 'text', text: '[Scribe 巡检] 当前进度已接近本轮时间预算（或连续多次报错），请停止开启新思路：立刻核对并保留当前最佳可编译通过的 src/ 实现，跑一次最小验证后立即结束本轮输出总结，不要继续微调。' }] }, abort.signal)).catch(() => {});
    }
    if (wrapUpSent && idleMs >= 120_000 && now - wrapUpAt >= 120_000) {
      watchdogActions.push('abort:stagnant');
      stopStagnant(new Error(`Worker aborted after two minutes of silence following steer (${toolCallsCount} tool calls)`));
    }
  }, Math.min(30_000, Math.max(5_000, Math.floor(timeout / 10))));
  try {
    await bounded(Promise.race([work(), stagnant]), timeout, 'Worker timed out');
  } catch (error) {
    timedOut = (error instanceof Error && error.message === 'Worker timed out') || watchdogActions.includes('abort:stagnant');
    diagnostic = [diagnostic, String(error)].filter(Boolean).join(' ');
    abort.abort();
    try {
      await bounded(Promise.resolve(controller.cancel({ sessionId })), 5000, 'Worker cancellation timed out');
    } catch (cancelError) { diagnostic += ' ' + String(cancelError); }
    try {
      const agent = findAgent();
      if (agent) await bounded(agent.whenIdle(), 5000, 'Worker still active after cancellation');
    } catch (idleError) { diagnostic += ' ' + String(idleError); }
  } finally {
    clearInterval(watchdog);
    finish();
    if (typeof off === 'function') off();
  }
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  return { turns, inputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens,
    cacheHitRate: inputTokens ? cacheReadTokens / inputTokens : 0, toolPrecision: analyzeTrajectory({ jsonlContent: tools.join('\n') }).toolPrecision,
    diagnostic, finalText, watchdogActions, timedOut, agentExit: diagnostic ? 1 : 0 };
}

async function explore(ctx: any, cfg: ExploreWebDriverConfig, secrets: string[], hmacSecret: string) {
  const started = Date.now();
  const { repoRoot, task, baselines } = cfg;
  const rounds: Round[] = [];
  const log = (s: string) => console.error('[explore-web] ' + s);
  const loader = await waitForService<any>(ctx, 'loader');
  await loader.await();
  const [controller, agents, roles] = await Promise.all(
    ['sessionController', 'agents', 'rolesEpic'].map(k => waitForService<any>(ctx, k, 25000)));
  if (await git(repoRoot, 'rev-parse', '--show-toplevel') !== repoRoot ||
      await git(repoRoot, 'branch', '--show-current') !== 'main' || await git(repoRoot, 'status', '--porcelain')) {
    throw new Error('Expected a clean baseline checkout on main');
  }
  const baselineCommit = await git(repoRoot, 'rev-parse', 'HEAD');
  let bestCommit = baselineCommit, epicId = '';
  let prevNodeId: string | null = null;
  let incumbent = baselines[1], stage2Incumbent: BenchScore | null = null;
  const env = strippedEnvironment();
  const benchmark = { task, pristine: cfg.pristineDir, timeout: cfg.benchTimeoutMs, env, secrets, populatePristine: capturePristine(cfg.pristineDir) };
  const snapshot = (completed: boolean) => publish(cfg.outJsonPath, { completed, arm: 'treatment', epicId, baselineCommit, bestCommit,
    baselines, stage2Incumbent, rounds, summary: computeExploreArmSummary(baselines, rounds, Date.now() - started, stage2Incumbent, true) }, hmacSecret);

  try {
    const graph = await waitForService<any>(ctx, 'workbenchGraph', 15000);
    await bounded(Promise.resolve(graph.bootstrapArchitecture?.(repoRoot)), 15_000, 'bootstrapArchitecture timeout');
  } catch (error) { log('Warning: architecture bootstrap skipped: ' + redactSecrets(String(error), secrets)); }
  for (let r = 1; r <= cfg.rounds; r++) {
    const t = Date.now(), parent = bestCommit, nodeId = 'round-' + r, branch = 'exp/' + nodeId, sessionId = 'worker-r' + r;
    const stage: Stage = cfg.startStage === 2 || (cfg.stageShiftRound > 0 && r >= cfg.stageShiftRound) ? 2 : 1;
    const baseline = baselines[stage];
    if (!baseline) throw new Error('Missing pristine baseline for Stage ' + stage);
    if (stage === 2 && stage2Incumbent === null) {
      stage2Incumbent = (await verify(benchmark, repoRoot, stage, parent)).score;
      if (stage2Incumbent.direction !== baseline.direction) throw new Error('Stage 2 metric direction mismatch');
      incumbent = stage2Incumbent.passed_redline ? stage2Incumbent : baseline;
    }
    const bestMetric = incumbent.passed_redline ? incumbent.primary_metric : null;
    const node = { id: nodeId, title: `第 ${r} 轮（阶段 ${stage}）`, description: stage === 1 ? task.stage1Goal : task.stage2Shift,
      baseRef: parent, dependsOn: prevNodeId ? [prevNodeId] : [], mergePolicy: 'keep_branch', claimPaths: ['src'], lineRef: branch };
    if (r === 1) {
      epicId = roles.createEpic({ repoKey: repoRoot, title: `[探索] ${task.title}`, objective: task.stage1Goal,
        nodes: [node], baseCommitOid: baselineCommit, mode: 'execute' }).id;
    } else {
      const epic = roles.getEpic(epicId);
      if (!epic) throw new Error('Exploration epic disappeared: ' + epicId);
      roles.reviseEpic(epicId, { reason: `启动第 ${r} 轮探索（阶段 ${stage}）`, nodes: [...epic.nodes, node] });
    }
    await git(repoRoot, 'switch', '-c', branch, parent);
    const { run } = roles.epics.recordNodeAttemptStart(epicId, nodeId, { sessionId, repoRoot, workspaceRoot: repoRoot,
      assigneeRole: 'worker', lineRef: branch, commitOid: parent, parentCommitOid: parent });
    let settled = false, failureSummary = 'Round interrupted before settlement';
    try {
      roles.dispatcher.emitEvent({ type: 'node_dispatched', epicId, nodeId, run });
      log(`${node.title} started (${sessionId}, parent ${parent.slice(0, 10)})`);
      const prompt = buildExploreRoundPrompt(task, 'treatment', r, cfg.rounds, stage, baseline, rounds, { ...incumbent, primary_metric: bestMetric });
      const { finalText, diagnostic: workerError, timedOut, watchdogActions, ...usage } = await runWorker(ctx, controller, agents, sessionId, repoRoot, prompt, cfg.roundTimeoutMs);
      if (await git(repoRoot, 'branch', '--show-current') !== branch || await git(repoRoot, 'rev-parse', 'main') !== parent) {
        throw new Error('Worker changed the exploration branch or incumbent ref');
      }
      let diagnostic = workerError, score: BenchScore | undefined, benchExit: number | null = null;
      let commit = parent;
      try {
        restoreExploreInputs(benchmark, repoRoot);
        await git(repoRoot, 'reset', '--mixed', parent);
        await git(repoRoot, 'add', '-A', '-f', '--', 'src');
        await git(repoRoot, 'commit', '--allow-empty', '-m', branch);
        commit = await git(repoRoot, 'rev-parse', 'HEAD');
        if (await git(repoRoot, 'status', '--porcelain', '--', 'src')) throw new Error('Dirty committed source');
        const result = await verify(benchmark, repoRoot, stage, commit);
        benchExit = result.code;
        if (result.score.direction !== baseline.direction) throw new Error('Metric direction changed within stage');
        score = result.score;
      } catch (error) { diagnostic = [diagnostic, String(error)].filter(Boolean).join(' '); }
      const classification = classifyExploreOutcome({ agentExit: usage.agentExit, benchExit, score, baseline, bestMetric, diagnostic, timedOut });
      const status = exploreRoundStatus(classification, score, { ...incumbent, primary_metric: bestMetric });
      await git(repoRoot, 'switch', '--discard-changes', 'main');
      await git(repoRoot, 'reset', '--hard', parent);
      if (status === 'promoted') {
        await git(repoRoot, 'merge', '--ff-only', commit);
        bestCommit = commit;
        incumbent = score!;
      }
      await git(repoRoot, 'clean', '-fdx', '-e', '.workbench/');
      const metric = score?.primary_metric ?? null;
      const { category: failureCategory, reuseVerdict, failedChecks, reason } = classification;
      const resumableRef = reuseVerdict === 'resumable' && isBetterMetric(metric, bestMetric, baseline.direction) ? commit : undefined;
      const details = { failureCategory, reuseVerdict, failedChecks, watchdogActions, ...(resumableRef ? { resumableRef } : {}) };
      const summary = redactSecrets(`${status} ${JSON.stringify(details)} ${reason}. ${finalText.replace(/\s+/g, ' ')}`.trim(), secrets).slice(0, 400);
      const outcome = status === 'promoted' || status === 'discarded' ? 'passed' : 'failed';
      roles.epics.recordNodeAttemptFinish(epicId, nodeId, run.runId, { outcome, commitOid: commit, worktreeMerged: status === 'promoted',
        metrics: sanitizeExploreMetrics(score?.metrics ?? (metric === null ? {} : { primary_metric: metric })), summary });
      settled = true;
      roles.dispatcher.emitEvent({ type: 'node_settled', epicId, nodeId, runId: run.runId, outcome });
      rounds.push({ round: r, stage, parent, commit, status, primary_metric: metric, ...details,
        delta_vs_best: metric !== null && bestMetric !== null ? metric - bestMetric : null, short_summary: summary,
        durationMs: Date.now() - t, diagnostic: redactSecrets(diagnostic, secrets).slice(-600), benchExit, ...usage });
      prevNodeId = nodeId;
      if (failureCategory !== 'infra_error') {
        try {
          const workbenchGraph = ctx.get?.('workbenchGraph');
          if (workbenchGraph) {
            const { anchor, basisPaths } = resolveExploreNoteAnchor(repoRoot, task.editablePaths);
            const statusLabel: Record<string, string> = {
              promoted: '已晋级',
              discarded: '未优于基线',
              failed_redline: '触发红线失败',
              failed: '执行失败',
            };
            const verdictLabel: Record<string, string> = {
              promote_candidate: '可晋级',
              resumable: '可基于该分支续作',
              dead_end: '死路（避免重复）',
              retry_infra: '基础设施重试',
            };
            const st = statusLabel[status] ?? status;
            const vd = verdictLabel[reuseVerdict] ?? reuseVerdict;
            await bounded(Promise.resolve(workbenchGraph.recordNote(repoRoot, {
              anchor, kind: status === 'promoted' ? 'decision' : 'pitfall',
              topic: `第 ${r} 轮探索（阶段 ${stage}）：${st}`,
              conclusion: `${st}（主指标=${metric ?? '无'}，复用判定=${vd}）：${reason}`,
              body: `候选分支 \`${branch}\`（提交 \`${commit.slice(0, 12)}\`，父提交 \`${parent.slice(0, 12)}\`）。\n${summary}`,
              basisPaths, trustState: 'observed', actorRole: 'scribe', updatedBy: 'scribe',
            })), 5000, 'Scribe note timed out');
          }
        } catch (error) { log('Scribe note skipped: ' + redactSecrets(String(error), secrets)); }
      }
      log(`${node.title} ${status} metric=${metric ?? 'none'}`);
    } catch (error) {
      failureSummary = redactSecrets(String(error), secrets).slice(0, 400);
      throw error;
    } finally {
      try {
        if (!settled) {
          roles.epics.recordNodeAttemptFinish(epicId, nodeId, run.runId, { outcome: 'failed', summary: failureSummary });
          roles.dispatcher.emitEvent({ type: 'node_settled', epicId, nodeId, runId: run.runId, outcome: 'failed' });
        }
      } finally { snapshot(false); }
    }
  }
  if (roles.getEpic(epicId)?.status === 'done') roles.dispatcher.emitEvent({ type: 'epic_completed', epicId });
  snapshot(true);
}

export function apply(ctx: any): void {
  const path = process.env.DSH_EXPLORE_WEB_CONFIG;
  const hmacSecret = process.env.DSH_EXPLORE_HMAC;
  delete process.env.DSH_EXPLORE_HMAC;
  delete process.env.DSH_EXPLORE_WEB_CONFIG;
  if (!path) return;
  if (!hmacSecret || !/^[a-f0-9]{64}$/i.test(hmacSecret)) throw new Error('Missing or invalid explore signing key');
  const cfg = loadConfig(path);
  const secrets = Object.entries(process.env).filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key))
    .map(([, value]) => value).filter((v): v is string => !!v);
  void (async () => {
    const appExit = await waitForService<(code: number) => void>(ctx, 'appExit');
    try {
      await explore(ctx, cfg, secrets, hmacSecret);
      if (cfg.keepWebOpen) console.error('[explore-web] COMPLETED — keeping /workbench UI alive');
      else appExit(0);
    } catch (error) {
      const fatalError = redactSecrets(String(error), secrets);
      console.error('[explore-web] ' + fatalError);
      try {
        publish(cfg.outJsonPath, { completed: false, fatalError }, hmacSecret);
      } finally { appExit(1); }
    }
  })().catch(error => console.error('[explore-web] ' + redactSecrets(String(error), secrets)));
}
