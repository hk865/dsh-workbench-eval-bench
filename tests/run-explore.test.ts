import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveEvalsRoot } from '../scripts/fetch-repos.js';
import { pairedBootstrapCI } from '../src/eval-store.js';
import { EXPLORE_TASKS, buildExploreRoundPrompt, buildExploreWebOverlayYaml, options, computeExploreArmSummary, isBetterMetric, parseExploreBenchOutput, sanitizeExploreMetrics, signExploreSnapshot, verifyExploreSnapshot } from '../src/run-explore.js';

const initial = { direction: 'minimize', passed_redline: true, primary_metric: 12 } as const;
const json = JSON.stringify(initial);
describe('live Treatment options', () => {
  it('distinguishes an omitted port from an ephemeral port', () => {
    expect(options([])).toMatchObject({ webPort: undefined, keepWebOpen: false });
    for (const port of [0, 8080, 65535]) {
      expect(options(['--web-port', String(port), '--keep-web-open'])).toMatchObject({ webPort: port, keepWebOpen: true });
    }
    for (const port of ['-1', '65536', '1.2', 'abc', '']) {
      expect(() => options([`--web-port=${port}`])).toThrow(/web-port/);
    }
  });

  it('rejects web options for a control-only run', () => {
    for (const args of [['--web-port', '4173'], ['--keep-web-open']]) {
      expect(() => options(['--arm', 'control', ...args])).toThrow(/--arm control.*--web-port.*--keep-web-open/);
    }
  });

  it('encodes a Cordis patch including paths with YAML punctuation', () => {
    const path = '/tmp/build #1/explore: driver.js';
    // The overlay uses the JSON subset of YAML 1.2.
    expect(JSON.parse(buildExploreWebOverlayYaml(path))).toEqual([
      { id: 'dsh-workbench-graph', config: { knowledgeMode: 'shadow' } },
      { id: 'dsh-workbench-roles-epic', config: { knowledgeMode: 'shadow' } },
      { insert: [{ id: 'dsh-eval-explore-web-driver', name: path, disabled: false }] },
    ]);
  });
});

describe('exploration score', () => {
  it('reads only the final nonblank line', () => {
    expect(parseExploreBenchOutput(json)).toEqual(initial);
    expect(parseExploreBenchOutput(`compile diagnostic\r\n${json}\r\n \n`)).toEqual(initial);
    for (const s of ['', 'not JSON', `${json}\nbroken`, '{}', 'null', json.replace('12', '"12"'), json.replace('true', '"true"'), json.replace('minimize', 'unknown')]) expect(() => parseExploreBenchOutput(s)).toThrow();
  });
  it('requires one result matching the expected task and stage', () => {
    const expected = { task: 'explore-string-search', stage: 1 };
    const result = { ...initial, ...expected };
    const line = JSON.stringify(result);
    expect(parseExploreBenchOutput(line, expected)).toEqual(result);
    expect(() => parseExploreBenchOutput(`${line}\n${line}`, expected)).toThrow();
    expect(() => parseExploreBenchOutput(`${json}\n${line}`, expected)).toThrow();
    expect(() => parseExploreBenchOutput(line, { task: 'explore-mini-vcs' })).toThrow();
    expect(() => parseExploreBenchOutput(line, { stage: 2 })).toThrow();
    expect(() => parseExploreBenchOutput(json, expected)).toThrow();
  });
  it('recognizes strict improvements and missing incumbents', () => {
    expect(isBetterMetric(2, 3, 'minimize')).toBe(true);
    expect(isBetterMetric(2, 3, 'maximize')).toBe(false);
    expect(isBetterMetric(3, 2, 'maximize')).toBe(true);
    expect(isBetterMetric(3, 3, 'minimize')).toBe(false);
    expect(isBetterMetric(null, 3, 'minimize')).toBe(false);
    expect(isBetterMetric(0, null, 'maximize')).toBe(true);
  });
});
const row = { round: 1, stage: 1, status: 'promoted', primary_metric: 6, delta_vs_best: -6, short_summary: 'Improved incumbent', diagnostic: '', durationMs: 20, turns: 2, inputTokens: 100, uncachedInputTokens: 80, outputTokens: 20, reasoningTokens: 2, cacheHitRate: 0.2, parent: 'base', commit: 'candidate', agentExit: 0, benchExit: 0,
  toolPrecision: { workbenchToolCalls: 0, bashCalls: 1, bashSearchCalls: 0, phaseAppropriateness: { exploreUsedCodeSymbols: false, exploreUsedGraph: false, postEditUsedWorkspaceDiff: false, closureRecordedNote: false, score: 0 } } } as const;
it('authenticates explore snapshots and validates the signed schema', () => {
  const key = 'ab'.repeat(32), parent = '1'.repeat(40), commit = '2'.repeat(40);
  const baselines = { 1: initial, 2: null };
  const rounds = [{ ...row, parent, commit }];
  const payload = { completed: true, arm: 'treatment', epicId: 'epic', baselineCommit: parent, bestCommit: commit,
    baselines, stage2Incumbent: null, rounds, summary: computeExploreArmSummary(baselines, rounds, 20) };
  const signature = signExploreSnapshot(payload, key);
  const signed = JSON.stringify({ ...payload, signature }, null, 2);
  expect(verifyExploreSnapshot(signed, key)).toEqual(payload);
  expect(() => verifyExploreSnapshot(JSON.stringify(payload), key)).toThrow(/signature/);
  expect(() => verifyExploreSnapshot(JSON.stringify({ ...payload, completed: false, signature }), key)).toThrow(/signature/);
  expect(() => verifyExploreSnapshot(signed, 'cd'.repeat(32))).toThrow(/signature/);
  const malformed = { ...payload, rounds: [null] };
  expect(() => verifyExploreSnapshot(JSON.stringify({ ...malformed, signature: signExploreSnapshot(malformed, key) }), key)).toThrow(/schema/);
});

it('retains at most 64 legal finite metrics', () => {
  const raw: Record<string, unknown> = { 'bad key': 1, '': 0, ['x'.repeat(65)]: 1, nan: NaN, inf: Infinity, text: '4', 'stage-2.time_ms': 0 };
  for (let i = 0; i < 70; i++) raw['m' + i] = i;
  const result = sanitizeExploreMetrics(raw);
  expect(Object.keys(result)).toEqual(['stage-2.time_ms', ...Array.from({ length: 63 }, (_, i) => 'm' + i)]);
  expect(result.m62).toBe(62);
  expect(sanitizeExploreMetrics()).toEqual({});
});

it('aggregates within each stage and counts tokens in rejected rounds', () => {
  const s = computeExploreArmSummary({ 1: initial, 2: { ...initial, primary_metric: 4, direction: 'maximize' } }, [row, { ...row, stage: 2, primary_metric: 8 }, { ...row, stage: 2, status: 'discarded', primary_metric: 5 }, { ...row, status: 'failed_redline', primary_metric: 1 }], 99);
  expect(s).toMatchObject({ baselineStage1Metric: 12, bestStage1Metric: 6, baselineStage2Metric: 4, bestStage2Metric: 8, stage1Speedup: 2, stage2Speedup: 2, promotedRounds: 2, discardedRounds: 1, failedRounds: 1, totalInputTokens: 400, totalUncachedInputTokens: 320, totalOutputTokens: 80, avgCacheHitRate: 0.2, totalDurationMs: 99 });
  expect(s.improvementPerMillionTokens).toBeCloseTo(2e6 / 480);
  expect(computeExploreArmSummary({ 1: initial, 2: null }, [], 0).stage2Speedup).toBeNull();
});
it.each([0, NaN])('uses the default bootstrap sample count for %s iterations', iterations => {
  const deltas = [-1, 2, 4];
  const ci = pairedBootstrapCI(deltas, iterations);
  expect([ci.mean, ci.ciLow, ci.ciHigh].every(Number.isFinite)).toBe(true);
  expect(ci).toEqual(pairedBootstrapCI(deltas));
});
it('measures the carried incumbent against the pristine Stage 2 baseline', () => {
  const summary = computeExploreArmSummary({ 1: initial, 2: initial }, [{ ...row, stage: 2, status: 'discarded' }], 20, { ...initial, primary_metric: 6 });
  expect(summary).toMatchObject({ baselineStage2Metric: 12, bestStage2Metric: 6, stage2Speedup: 2 });
});
it('scopes the active contract and carries objective history', () => {
  const task = EXPLORE_TASKS[0]!;
  const first = buildExploreRoundPrompt(task, 'control', 1, 10, 1, initial, []);
  expect(first).toContain(task.stage1Goal); expect(first).not.toMatch(/SUPERSEDE|\.workbench/);
  const next = buildExploreRoundPrompt(task, 'treatment', 6, 10, 2, initial, [row]);
  for (const part of ['Round 6 / 10', 'SUPERSEDE Stage 1', task.stage2Shift, '.workbench/', 'delta_vs_best', '1 | 1 | PROMOTED | 6 | -6', './bench.sh --stage 2']) expect(next).toContain(part);
});
it('resolves each registered repository and verifier', () => {
  expect(EXPLORE_TASKS.map(t => t.id).sort()).toEqual(['explore-cuda-operator', 'explore-mini-vcs', 'explore-string-search']);
  for (const task of EXPLORE_TASKS) {
    const base = join(resolveEvalsRoot(), task.baseDir);
    expect(statSync(base).isDirectory()).toBe(true);
    expect(task.editablePaths).toEqual(['src/']);
    expect(task.immutablePaths).toEqual(['bench/', 'include/', 'Makefile', 'bench.sh']);
    for (const file of ['README.md', task.referencesFile, ...task.immutablePaths, ...task.editablePaths]) expect(existsSync(join(base, file)), `${task.id}: ${file}`).toBe(true);
  }
});
