import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildArmInvocation,
  executeArmCli,
  parseCliArgs,
  renderPairedAbMarkdown,
  spawnCliWithPrompt,
  runPairedAb,
  type ArmOutcome,
  type RouteMetadata,
} from '../src/run-ab.js';
import {
  RouteFallbackError,
  buildRouteEnvironment,
  collectRouteSecrets,
  createRouteRotation,
  defaultRouteKeyPaths,
  executeWithRouteFallback,
  redactSecrets,
  resolveUtc8Window,
  routeRotationLockPath,
  selectCostAwareRoute,
  type RouteKeyPaths,
} from '../src/route-selector.js';
import type { BenchmarkTask, TrajectoryReport } from '../src/types.js';

const FAKE_SECRETS = {
  'opencode-1': 'fake-opencode-key-1-aaaa',
  'opencode-2': 'fake-opencode-key-2-bbbb',
  ollama: 'fake-ollama-key-cccc',
  deepseek: 'fake-deepseek-key-dddd',
} as const;

const ALL_FAKE_SECRETS: readonly string[] = Object.values(FAKE_SECRETS);
const ROUTE_IDS = ['opencode-1', 'opencode-2', 'ollama', 'deepseek'] as const;

type FakeRouteId = keyof typeof FAKE_SECRETS;

const SAMPLE_TASK: BenchmarkTask = {
  id: 'route-sample',
  kind: 'greenfield',
  domain: 'backend',
  languages: ['typescript'],
  title: 'Route Sample Task',
  smokeCommand: 'npm run smoke',
  verifyCommand: 'npm test',
  prompt: 'Implement the missing ledger validation without breaking existing tests.',
};

let tmpDir = '';
let keyPaths: RouteKeyPaths;

/** Builds a Date whose UTC+8 wall clock reads year-month-day hour:minute. */
function utc8(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute));
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'dsh-route-sel-'));
  keyPaths = {
    'opencode-1': join(tmpDir, 'Opencode_api.txt'),
    'opencode-2': join(tmpDir, 'Opencode_api _2.txt'),
    ollama: join(tmpDir, 'Ollama_api.txt'),
    deepseek: join(tmpDir, 'api-key.txt'),
  };
  for (const route of ROUTE_IDS) {
    writeFileSync(keyPaths[route], FAKE_SECRETS[route], 'utf8');
  }
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('resolveUtc8Window', () => {
  it('maps UTC+8 clock hours to windows independently of the host TZ', () => {
    const originalTz = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const amStart = resolveUtc8Window(utc8(2026, 11, 5, 9, 0));
      expect(amStart.window).toBe('opencode_peak_am');
      expect(amStart.hour).toBe(9);
      expect(amStart.utcOffsetMinutes).toBe(480);
      expect(amStart.priority[0]).toBe('ollama');
      expect(amStart.priority).toEqual(['ollama', 'opencode-1', 'opencode-2', 'deepseek']);

      const amEnd = resolveUtc8Window(utc8(2026, 11, 5, 11, 59));
      expect(amEnd.window).toBe('opencode_peak_am');
      expect(amEnd.hour).toBe(11);

      const pmStart = resolveUtc8Window(utc8(2026, 11, 5, 14, 0));
      expect(pmStart.window).toBe('opencode_peak_pm');
      expect(pmStart.hour).toBe(14);
      expect(pmStart.priority[0]).toBe('ollama');

      const pmEnd = resolveUtc8Window(utc8(2026, 11, 5, 17, 59));
      expect(pmEnd.window).toBe('opencode_peak_pm');
      expect(pmEnd.hour).toBe(17);

      const offpeakSamples: Array<[number, number, number]> = [
        [5, 0, 5],
        [12, 0, 12],
        [12, 30, 12],
        [18, 0, 18],
        [18, 30, 18],
        [19, 59, 19],
      ];
      for (const [hour, minute, expectedHour] of offpeakSamples) {
        const resolution = resolveUtc8Window(utc8(2026, 11, 5, hour, minute));
        expect(resolution.window).toBe('offpeak');
        expect(resolution.hour).toBe(expectedHour);
        expect(resolution.priority).toEqual(['opencode-1', 'opencode-2', 'ollama', 'deepseek']);
      }

      const nightSamples: Array<[number, number]> = [
        [20, 0],
        [0, 30],
        [4, 59],
      ];
      for (const [hour, minute] of nightSamples) {
        const resolution = resolveUtc8Window(utc8(2026, 11, 5, hour, minute));
        expect(resolution.window).toBe('ollama_peak_night');
        expect(resolution.hour).toBe(hour);
        expect(resolution.priority[0]).toBe('opencode-1');
      }
    } finally {
      if (originalTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTz;
      }
    }
  });
});

describe('createRouteRotation', () => {
  it('uses strict decimal parsing and the last valid duplicate record', () => {
    const stateFile = join(tmpDir, 'rotation-state.txt');
    writeFileSync(stateFile, [
      'opencode-1,opencode-2:1',
      'opencode-1,opencode-2:1abc',
      'opencode-1,opencode-2:-2',
      'other-group:4',
      'opencode-1,opencode-2:0',
      'opencode-1,opencode-2:bad',
      'opencode-1,opencode-2:1000000000',
      'opencode-1,opencode-2:9007199254740993',
    ].join('\n'), 'utf8');
    const rotation = createRouteRotation({ stateFile });
    expect(rotation.get('opencode-1,opencode-2')).toBe(0);
    rotation.set('opencode-1,opencode-2', 1);
    const lines = readFileSync(stateFile, 'utf8').trim().split('\n');
    expect(lines.filter((line) => line.startsWith('opencode-1,opencode-2:'))).toEqual(['opencode-1,opencode-2:1']);
    expect(lines).toContain('other-group:4');
  });

  it('releases the atomic directory lock and preserves records under concurrent writers', async () => {
    const stateFile = join(tmpDir, 'concurrent-rotation.txt');
    createRouteRotation({ stateFile }).set('seed', 1);
    expect(existsSync(stateFile + '.lock.d')).toBe(false);

    const moduleUrl = new URL('../src/route-selector.ts', import.meta.url).href;
    await Promise.all(Array.from({ length: 8 }, (_, index) => promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      "const { createRouteRotation } = await import('" + moduleUrl + "');" +
        "createRouteRotation({ stateFile: process.argv[1] }).set(process.argv[2], 1);",
      stateFile,
      'group-' + index,
    ])));
    const text = readFileSync(stateFile, 'utf8');
    for (let index = 0; index < 8; index += 1) expect(text).toContain('group-' + index + ':1');
    expect(text).toContain('seed:1');
    expect(existsSync(stateFile + '.lock.d')).toBe(false);
  });

  it('waits for an existing atomic directory lock without stealing it', async () => {
    const stateFile = join(tmpDir, 'held-lock-state.txt');
    const lockPath = stateFile + '.lock.d';
    mkdirSync(lockPath);
    const moduleUrl = new URL('../src/route-selector.ts', import.meta.url).href;
    const pending = promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      "const { createRouteRotation } = await import('" + moduleUrl + "');" +
        "createRouteRotation({ stateFile: process.argv[1] }).set('held', 1);",
      stateFile,
    ]);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    expect(existsSync(lockPath)).toBe(true);
    rmSync(lockPath, { recursive: true, force: true });
    await pending;
    expect(readFileSync(stateFile, 'utf8')).toContain('held:1');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('accepts exactly nine cursor digits and rejects larger integers', () => {
    const stateFile = join(tmpDir, 'cursor-bound-state.txt');
    writeFileSync(stateFile, 'group:000000001\ngroup:999999999\ngroup:1000000000\n', 'utf8');
    expect(createRouteRotation({ stateFile }).get('group')).toBe(999_999_999);
  });

  it('rejects cursor values with trailing whitespace instead of trimming them', () => {
    const stateFile = join(tmpDir, 'trailing-space-state.txt');
    writeFileSync(stateFile, 'opencode-1,opencode-2:1 \n', 'utf8');
    expect(createRouteRotation({ stateFile }).get('opencode-1,opencode-2')).toBe(0);
    writeFileSync(stateFile, 'opencode-1,opencode-2:1\r\n', 'utf8');
    expect(createRouteRotation({ stateFile }).get('opencode-1,opencode-2')).toBe(1);
  });

  it('uses the same atomic directory lock path as shell unless explicitly overridden', () => {
    const stateFile = join(tmpDir, 'shared-state.txt');
    const saved = process.env.DSC_ROUTE_LOCK_FILE;
    try {
      delete process.env.DSC_ROUTE_LOCK_FILE;
      expect(routeRotationLockPath(stateFile)).toBe(stateFile + '.lock.d');
      for (const blank of ['', '   \t  ']) {
        process.env.DSC_ROUTE_LOCK_FILE = blank;
        expect(routeRotationLockPath(stateFile)).toBe(stateFile + '.lock.d');
      }
      process.env.DSC_ROUTE_LOCK_FILE = '  relative/custom.lock  ';
      expect(routeRotationLockPath(stateFile)).toBe('relative/custom.lock.lock.d');
      process.env.DSC_ROUTE_LOCK_FILE = '  ' + join(tmpDir, 'explicit.lock') + '  ';
      expect(routeRotationLockPath(stateFile)).toBe(join(tmpDir, 'explicit.lock.lock.d'));
      createRouteRotation({ stateFile }).set('group', 1);
      expect(existsSync(join(tmpDir, 'explicit.lock.lock.d'))).toBe(false);
      expect(readFileSync(stateFile, 'utf8')).toContain('group:1');
    } finally {
      if (saved === undefined) delete process.env.DSC_ROUTE_LOCK_FILE;
      else process.env.DSC_ROUTE_LOCK_FILE = saved;
    }
  });

  it('allocates distinct pair members to concurrent processes and advances two steps', async () => {
    const stateFile = join(tmpDir, 'concurrent-selection-state.txt');
    writeFileSync(stateFile, 'opencode-1,opencode-2:0\n', 'utf8');
    const moduleUrl = new URL('../src/route-selector.ts', import.meta.url).href;
    const script = "const { selectCostAwareRoute } = await import('" + moduleUrl + "');" +
      "const selection = selectCostAwareRoute({ now: new Date('2026-12-04T23:00:00Z')," +
      " keyPaths: JSON.parse(process.argv[1]), stateFile: process.argv[2] });" +
      "console.log(selection.route);";
    const outputs = await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', script, JSON.stringify(keyPaths), stateFile,
    ])));
    const routes = outputs.map((result) => result.stdout.trim()).sort();
    expect(routes).toEqual(['opencode-1', 'opencode-2']);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:0');
    expect(existsSync(stateFile + '.lock.d')).toBe(false);
  });

  it('allocates distinct pair members to competing async callers', async () => {
    const stateFile = join(tmpDir, 'async-selection-state.txt');
    const routes = await Promise.all(Array.from({ length: 12 }, async () => {
      await Promise.resolve();
      return selectCostAwareRoute({
        now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile,
      }).route;
    }));
    expect(routes.filter((route) => route === 'opencode-1')).toHaveLength(6);
    expect(routes.filter((route) => route === 'opencode-2')).toHaveLength(6);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:0');
  });

  it('does not commit a preflight selection when commitRotation is false', () => {
    const rotation = createRouteRotation({ initial: { 'opencode-1,opencode-2': 0 } });
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, rotation, commitRotation: false,
    });
    expect(selection.route).toBe('opencode-1');
    expect(rotation.get('opencode-1,opencode-2')).toBe(0);
  });
});

describe('selectCostAwareRoute', () => {
  it('prefers ollama during opencode peak windows', () => {
    const samples: Array<[Date, 'opencode_peak_am' | 'opencode_peak_pm', number]> = [
      [utc8(2026, 11, 5, 9, 0), 'opencode_peak_am', 9],
      [utc8(2026, 11, 5, 11, 59), 'opencode_peak_am', 11],
      [utc8(2026, 11, 5, 14, 0), 'opencode_peak_pm', 14],
      [utc8(2026, 11, 5, 17, 59), 'opencode_peak_pm', 17],
    ];
    for (const [now, expectedWindow, expectedHour] of samples) {
      const selection = selectCostAwareRoute({ now, keyPaths, rotation: createRouteRotation() });
      expect(selection.window).toBe(expectedWindow);
      expect(selection.hour).toBe(expectedHour);
      expect(selection.route).toBe('ollama');
      expect(selection.candidates[0]).toBe('ollama');
    }
  });

  it('alternates the opencode pair across night selections via the shared state file', () => {
    const stateFile = join(tmpDir, 'rotation-state.txt');
    writeFileSync(stateFile, 'other-group:3\n', 'utf8');

    const first = selectCostAwareRoute({ now: utc8(2026, 11, 5, 20, 0), keyPaths, stateFile });
    expect(first.window).toBe('ollama_peak_night');
    expect(first.hour).toBe(20);
    expect(first.route).toBe('opencode-1');
    expect(first.route).not.toBe('ollama');
    const afterFirst = readFileSync(stateFile, 'utf8');
    expect(afterFirst).toContain('opencode-1,opencode-2:1');
    expect(afterFirst).toContain('other-group:3');

    const second = selectCostAwareRoute({ now: utc8(2026, 11, 6, 0, 30), keyPaths, stateFile });
    expect(second.route).toBe('opencode-2');
    expect(second.route).not.toBe('ollama');
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:0');

    const third = selectCostAwareRoute({ now: utc8(2026, 11, 6, 4, 59), keyPaths, stateFile });
    expect(third.route).toBe('opencode-1');
  });

  it('rotates the opencode pair on offpeak hours and keeps ollama/deepseek as the tail', () => {
    const rotation = createRouteRotation();
    const first = selectCostAwareRoute({ now: utc8(2026, 11, 5, 5, 0), keyPaths, rotation });
    expect(first.window).toBe('offpeak');
    expect(first.route).toBe('opencode-1');

    const second = selectCostAwareRoute({ now: utc8(2026, 11, 5, 12, 30), keyPaths, rotation });
    expect(second.window).toBe('offpeak');
    expect(second.route).toBe('opencode-2');
    expect(second.candidates.slice(-2)).toEqual(['ollama', 'deepseek']);

    const third = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 18, 30),
      keyPaths,
      rotation: createRouteRotation(),
    });
    expect(third.route).toBe('opencode-1');
    expect(third.candidates).toEqual(['opencode-1', 'opencode-2', 'ollama', 'deepseek']);
  });

  it('degrades through missing/empty keys and never leaks key material', () => {
    unlinkSync(keyPaths['opencode-1']);
    const missingFirst = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 12, 30),
      keyPaths,
      rotation: createRouteRotation(),
    });
    expect(missingFirst.route).toBe('opencode-2');
    expect(missingFirst.skipped).toContainEqual({ route: 'opencode-1', reason: 'missing_key' });

    writeFileSync(keyPaths['opencode-2'], '   \n', 'utf8');
    const emptySecond = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 12, 30),
      keyPaths,
      rotation: createRouteRotation(),
    });
    expect(emptySecond.route).toBe('ollama');
    expect(emptySecond.skipped).toContainEqual({ route: 'opencode-2', reason: 'empty_key' });

    unlinkSync(keyPaths.ollama);
    const noOllama = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 12, 30),
      keyPaths,
      rotation: createRouteRotation(),
    });
    expect(noOllama.route).toBe('deepseek');

    unlinkSync(keyPaths.deepseek);
    let thrown: unknown;
    try {
      selectCostAwareRoute({ now: utc8(2026, 11, 5, 12, 30), keyPaths, rotation: createRouteRotation() });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('no available route for window offpeak');
    for (const route of ROUTE_IDS) {
      expect(message).toContain(route);
    }
    for (const secret of ALL_FAKE_SECRETS) {
      expect(message).not.toContain(secret);
    }
  });

  it('keeps overlay-only routes available when desktop key files are missing', () => {
    for (const route of ROUTE_IDS) unlinkSync(keyPaths[route]);
    const routeOverlayPaths = {
      'opencode-1': join(tmpDir, 'opencode-1.yml'),
      'opencode-2': join(tmpDir, 'opencode-2.yml'),
    };
    writeFileSync(routeOverlayPaths['opencode-1'], 'model: fake-1\n');
    writeFileSync(routeOverlayPaths['opencode-2'], 'model: fake-2\n');
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, routeOverlayPaths, rotation: createRouteRotation(),
    });
    expect(selection.route).toBe('opencode-1');
    expect(selection.candidates).toEqual(['opencode-1', 'opencode-2']);
    expect(selection.skipped).toContainEqual({ route: 'ollama', reason: 'missing_key' });

    const savedPatches = process.env.DSC_PATCHES;
    process.env.DSC_PATCHES = tmpDir;
    try {
      const fromPatches = selectCostAwareRoute({
        now: utc8(2026, 11, 5, 7, 0), keyPaths, rotation: createRouteRotation(),
      });
      expect(fromPatches.candidates).toEqual(['opencode-1', 'opencode-2']);
    } finally {
      if (savedPatches === undefined) delete process.env.DSC_PATCHES;
      else process.env.DSC_PATCHES = savedPatches;
    }
  });

  it('ignores a directory overlay and uses the valid route key instead', () => {
    const overlayDirectory = join(tmpDir, 'directory-overlay.yml');
    mkdirSync(overlayDirectory);
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0),
      keyPaths,
      routeOverlayPaths: { 'opencode-1': overlayDirectory },
      rotation: createRouteRotation(),
    });
    expect(selection.route).toBe('opencode-1');
    expect(selection.skipped).not.toContainEqual({ route: 'opencode-1', reason: 'missing_key' });

    const invocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      routeSelection: selection,
      routeKeyPaths: keyPaths,
      routeOverlayPaths: { 'opencode-1': overlayDirectory },
    });
    expect(invocation.args).toEqual(['--profile', 'headless', '--json', '-']);
  });

  it('skips failed routes before availability checks', () => {
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 12, 30),
      keyPaths,
      rotation: createRouteRotation(),
      failedRoutes: new Set(['opencode-1']),
    });
    expect(selection.route).toBe('opencode-2');
    expect(selection.skipped).toContainEqual({ route: 'opencode-1', reason: 'failed_route' });
  });

  it('builds desktop default key paths and honours path env overrides', () => {
    const envKeys = [
      'DSH_ROUTE_KEY_PATH_OPENCODE_1',
      'DSH_ROUTE_KEY_PATH_OPENCODE_2',
      'DSH_ROUTE_KEY_PATH_OLLAMA',
      'DSH_ROUTE_KEY_PATH_DEEPSEEK',
    ];
    const saved = envKeys.map((key) => [key, process.env[key]] as const);
    try {
      for (const key of envKeys) {
        delete process.env[key];
      }
      const defaults = defaultRouteKeyPaths('/home/example');
      expect(defaults['opencode-1']).toBe(join('/home/example', '桌面', 'opencode_api', 'Opencode_api.txt'));
      expect(defaults['opencode-2']).toBe(join('/home/example', '桌面', 'opencode_api', 'Opencode_api _2.txt'));
      expect(defaults.ollama).toBe(join('/home/example', '桌面', 'Ollama_api', 'Ollama_api.txt'));
      expect(defaults.deepseek).toBe(join('/home/example', '桌面', 'api-key-deepseek', 'api-key.txt'));

      process.env.DSH_ROUTE_KEY_PATH_OLLAMA = '/tmp/custom-ollama-key.txt';
      expect(defaultRouteKeyPaths('/home/example').ollama).toBe('/tmp/custom-ollama-key.txt');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

describe('executeWithRouteFallback', () => {
  it('falls back from a retryable 429 to the next candidate without leaking secrets', async () => {
    const fallbacks: Array<{ route: string; nextRoute: string | undefined; errorText: string }> = [];
    const result = await executeWithRouteFallback<string>({
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths },
      onFallback: (info) => {
        fallbacks.push({ route: info.route, nextRoute: info.nextRoute, errorText: info.error.message });
      },
      run: async (route) => {
        if (route === 'opencode-1') {
          throw new Error('429 Too Many Requests: received key ' + FAKE_SECRETS['opencode-1']);
        }
        return 'ok';
      },
    });

    expect(result.value).toBe('ok');
    expect(result.route).toBe('opencode-2');
    expect(result.selection?.route).toBe('opencode-1');
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.route).toBe('opencode-1');
    expect(result.attempts[0]?.retryable).toBe(true);
    expect(result.attempts[0]?.error).toContain('[REDACTED]');
    expect(JSON.stringify(result.attempts)).not.toContain(FAKE_SECRETS['opencode-1']);
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.nextRoute).toBe('opencode-2');
    expect(fallbacks[0]?.errorText).not.toContain(FAKE_SECRETS['opencode-1']);
  });

  it('throws RouteFallbackError with redacted attempts when every route fails retryably', async () => {
    const outcome = await executeWithRouteFallback<string>({
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths },
      run: async (route) => {
        throw new Error('503 Service Unavailable for ' + route + ' with key ' + FAKE_SECRETS[route]);
      },
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(outcome).toBeInstanceOf(RouteFallbackError);
    const error = outcome as RouteFallbackError;
    expect(error.name).toBe('RouteFallbackError');
    for (const route of ROUTE_IDS) {
      expect(error.message).toContain(route);
    }
    expect(error.message).toContain('[REDACTED]');
    for (const secret of ALL_FAKE_SECRETS) {
      expect(error.message).not.toContain(secret);
    }
  });

  it('rejects immediately on a non-retryable error with a redacted route-prefixed message', async () => {
    let calls = 0;
    const outcome = await executeWithRouteFallback<string>({
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths },
      run: async () => {
        calls += 1;
        throw new Error('boom EINVAL while reading ' + FAKE_SECRETS['opencode-1']);
      },
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(calls).toBe(1);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(RouteFallbackError);
    const error = outcome as Error;
    expect(error.message.startsWith('opencode-1:')).toBe(true);
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).not.toContain(FAKE_SECRETS['opencode-1']);
  });

  it('redacts secrets registered by an attempt before its final exception is built', async () => {
    const dynamicSecret = 'fake-dynamic-attempt-secret-9999';
    const outcome = await executeWithRouteFallback<string>({
      routes: ['opencode-1'],
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths },
      run: async (_route, { rememberSecret }) => {
        rememberSecret(dynamicSecret);
        throw new Error('503 provider error with ' + dynamicSecret);
      },
    }).then(() => undefined, (reason: unknown) => reason);
    expect(outcome).toBeInstanceOf(RouteFallbackError);
    expect((outcome as Error).message).toContain('[REDACTED]');
    expect((outcome as Error).message).not.toContain(dynamicSecret);
  });

  it('honours an explicit routes override and errors marked retryable', async () => {
    const result = await executeWithRouteFallback<string>({
      routes: ['opencode-2', 'ollama'],
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths },
      run: async (route) => {
        if (route === 'opencode-2') {
          const error = new Error('custom transient failure') as Error & { retryable?: boolean };
          error.retryable = true;
          throw error;
        }
        return 'second';
      },
    });

    expect(result.value).toBe('second');
    expect(result.route).toBe('ollama');
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.route).toBe('opencode-2');
    expect(result.attempts[0]?.retryable).toBe(true);
  });
});

describe('fallback rotation commit', () => {
  it('reserves the initial pair member atomically before a fallback succeeds', async () => {
    const stateFile = join(tmpDir, 'fallback-rotation.txt');
    writeFileSync(stateFile, 'opencode-1,opencode-2:0\n', 'utf8');
    const result = await executeWithRouteFallback({
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile },
      run: async (route) => {
        if (route === 'opencode-1') throw new Error('429 rate limit');
        return 'ok';
      },
    });
    expect(result.route).toBe('opencode-2');
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:1');
  });

  it('keeps the atomic reservation when every attempt fails', async () => {
    const stateFile = join(tmpDir, 'failed-rotation.txt');
    writeFileSync(stateFile, 'opencode-1,opencode-2:0\n', 'utf8');
    await executeWithRouteFallback({
      selection: { now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile },
      run: async () => { throw new Error('503 provider error'); },
    }).catch(() => undefined);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:1');
  });
  it('atomically reserves distinct members for concurrent self-selecting fallback batches', async () => {
    const stateFile = join(tmpDir, 'concurrent-fallback-state.txt');
    writeFileSync(stateFile, 'opencode-1,opencode-2:0\n', 'utf8');
    const moduleUrl = new URL('../src/route-selector.ts', import.meta.url).href;
    const script = "const { executeWithRouteFallback } = await import('" + moduleUrl + "');" +
      "const result = await executeWithRouteFallback({ selection: { now: new Date('2026-12-04T23:00:00Z')," +
      " keyPaths: JSON.parse(process.argv[1]), stateFile: process.argv[2] }," +
      " run: async (route) => { await new Promise((resolve) => setTimeout(resolve, 25)); return route; } });" +
      "console.log(result.route);";
    const outputs = await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', script, JSON.stringify(keyPaths), stateFile,
    ])));
    expect(outputs.map((result) => result.stdout.trim()).sort()).toEqual(['opencode-1', 'opencode-2']);
    // Starting at zero, two atomic reservations complete exactly one full two-step rotation.
    expect(readFileSync(stateFile, 'utf8').trim()).toBe('opencode-1,opencode-2:0');
    expect(existsSync(stateFile + '.lock.d')).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('redacts explicit secrets, bearer tokens, sk- tokens and api_key assignments', () => {
    expect(redactSecrets('prefix fake-opencode-key-1-aaaa suffix', [FAKE_SECRETS['opencode-1']])).toBe(
      'prefix [REDACTED] suffix',
    );
    expect(redactSecrets('fake-opencode-key-2-bbbb', ['  fake-opencode-key-2-bbbb  '])).toBe('[REDACTED]');
    expect(redactSecrets('Authorization: Bearer abc123.def-456', [])).toBe('Authorization: Bearer [REDACTED]');
    expect(redactSecrets('token sk-abcdef0123456789 end', [])).toBe('token [REDACTED] end');
    expect(redactSecrets('api_key="abcd1234secret"', [])).toBe('api_key="[REDACTED]"');
    expect(redactSecrets('ordinary text remains intact', [])).toBe('ordinary text remains intact');
    expect(redactSecrets(42 as unknown as string, [])).toBe('42');
    const escapedSecret = 'fake-"quoted"\\secret value';
    const escapedForm = JSON.stringify(escapedSecret).slice(1, -1);
    expect(redactSecrets(escapedSecret, [escapedSecret])).toBe('[REDACTED]');
    expect(redactSecrets(escapedForm, [escapedSecret])).toBe('[REDACTED]');
    expect(redactSecrets(encodeURIComponent(escapedSecret), [escapedSecret])).toBe('[REDACTED]');
  });

  it('preserves valid JSON, null and numeric/boolean literals while redacting quoted secret fields', () => {
    const input = '{"api_key":"demo","nested":{"API-KEY":"a\\"b"},"count":2}';
    const output = redactSecrets(input, []);
    expect(output).toBe('{"api_key":"[REDACTED]","nested":{"API-KEY":"[REDACTED]"},"count":2}');
    expect(() => JSON.parse(output)).not.toThrow();
    expect(redactSecrets("'api_key': 'demo'", [])).toBe("'api_key': '[REDACTED]'");

    const literals = '{"api_key":null,"token":true,"secret":42,"password":-1.5}';
    const literalOutput = redactSecrets(literals, []);
    expect(literalOutput).toBe(literals);
    expect(JSON.parse(literalOutput)).toEqual({ api_key: null, token: true, secret: 42, password: -1.5 });
    expect(redactSecrets('{"token":"demo","access_token":"abc"}', []))
      .toBe('{"token":"[REDACTED]","access_token":"[REDACTED]"}');
  });

  it('redacts numeric JSON scalar hits as quoted strings without breaking JSON', () => {
    const secret = '12345678';
    const output = redactSecrets('{"count":12345678}', [secret]);
    expect(output).toBe('{"count":"[REDACTED]"}');
    expect(JSON.parse(output)).toEqual({ count: '[REDACTED]' });
    expect(output).not.toContain(secret);

    const prefix = 'error: ';
    const embedded = redactSecrets(prefix + '{"count":12345678,"api_key":null}', [secret]);
    expect(embedded.startsWith(prefix)).toBe(true);
    expect(JSON.parse(embedded.slice(prefix.length))).toEqual({ count: '[REDACTED]', api_key: null });
    expect(embedded).not.toContain(secret);

    const arrayOutput = redactSecrets('{"values":[12345678,{"count":12345678}],"api_key":null}', [secret]);
    expect(JSON.parse(arrayOutput)).toEqual({
      values: ['[REDACTED]', { count: '[REDACTED]' }], api_key: null,
    });
    expect(arrayOutput).not.toContain(secret);
  });

  it('keeps top-level JSON scalar hits parseable as quoted strings', () => {
    for (const [input, secret] of [
      ['12345678', '12345678'],
      ['true', 'true'],
      ['false', 'false'],
      ['null', 'null'],
      ['"secret"', 'secret'],
    ] as const) {
      const output = redactSecrets(input, [secret]);
      expect(output).toBe('"[REDACTED]"');
      expect(JSON.parse(output)).toBe('[REDACTED]');
    }
  });

  it('keeps JSONL lines containing top-level scalar hits parseable', () => {
    const output = redactSecrets('12345678\ntrue\n"secret"\n{"count":7}\n', [
      '12345678', 'true', 'secret',
    ]);
    const records = output.trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(records).toEqual(['[REDACTED]', '[REDACTED]', '[REDACTED]', { count: 7 }]);
  });

  it('decides complete JSONL lines before scanning their brackets as containers', () => {
    const output = redactSecrets('"[1]"\n0\n', ['1']);
    const records = output.trimEnd().split('\n');
    expect(JSON.parse(records[0]!)).toBe('[REDACTED]');
    expect(records[1]).toBe('0');

    // A complete JSON line keeps its own leading/trailing whitespace.
    const padded = redactSecrets('  "[1]"  \n0\n', ['1']);
    const paddedRecords = padded.split('\n');
    expect(paddedRecords[0]).toBe('  "[REDACTED]"  ');
    expect(JSON.parse(paddedRecords[0]!)).toBe('[REDACTED]');

    // The same complete JSON string scalar as a whole document.
    expect(redactSecrets('"[1]"', ['1'])).toBe('"[REDACTED]"');
  });

  it('never quotes plain text when an invalid JSON container follows a scalar', () => {
    expect(redactSecrets('1e3[notes]', ['1e3'])).toBe('[REDACTED][notes]');
  });

  it('matches secrets across invalid JSON-looking plain-text brackets', () => {
    expect(redactSecrets('err alpha[notes]omega', ['alpha[notes]omega'])).toBe('err [REDACTED]');
  });

  it('treats brackets inside quoted literals as continuous plain text', () => {
    expect(redactSecrets('err "x[1]y"', ['1'])).toBe('err "x[[REDACTED]]y"');
    expect(redactSecrets("err can't read 'x[1]y'", ['1'])).toBe("err can't read 'x[[REDACTED]]y'");
    expect(redactSecrets("'err x[1]y", ['1'])).toBe("'err x[[REDACTED]]y");
    expect(redactSecrets("err ' [1] can't read", ['1'])).toBe("err ' [\"[REDACTED]\"] can't read");
  });

  it('redacts embedded JSON containers inside mixed lines without quoting outside text', () => {
    const output = redactSecrets('err {"a":1e3} 1e3', ['1e3']);
    expect(output).toBe('err {"a":"[REDACTED]"} [REDACTED]');
    const embedded = output.slice('err '.length, output.lastIndexOf(' [REDACTED]'));
    expect(JSON.parse(embedded)).toEqual({ a: '[REDACTED]' });
  });

  it('matches original and normalized JSON number spellings without rewriting misses', () => {
    const rawHit = redactSecrets('{"count":1e3}', ['1e3']);
    expect(JSON.parse(rawHit)).toEqual({ count: '[REDACTED]' });
    expect(rawHit).not.toContain('1e3');

    const normalizedHit = redactSecrets('{"count":1e3}', ['1000']);
    expect(JSON.parse(normalizedHit)).toEqual({ count: '[REDACTED]' });

    const missed = '{"count":1e3,"negativeZero":-0.00,"decimal":123.450}';
    expect(redactSecrets(missed, ['other-secret'])).toBe(missed);
    expect(redactSecrets('{"count":1e3}', ['other-secret'])).toBe('{"count":1e3}');
  });

  it('keeps every JSONL record parseable when a numeric scalar matches a secret', () => {
    const secret = '12345678';
    const output = redactSecrets(
      '{"count":12345678,"api_key":null}\n{"count":7,"message":"ok"}\n',
      [secret],
    );
    const records = output.trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(records).toEqual([
      { count: '[REDACTED]', api_key: null },
      { count: 7, message: 'ok' },
    ]);
    expect(output).not.toContain(secret);
  });

  it('keeps plain-text scalar redaction unquoted', () => {
    const secret = '12345678';
    expect(redactSecrets('failed count 12345678', [secret])).toBe('failed count [REDACTED]');
    expect(redactSecrets('api_key=12345678', [secret])).toBe('api_key=[REDACTED]');
    expect(redactSecrets('count=12345678', [secret])).toBe('count=[REDACTED]');
    expect(redactSecrets('plain-secret-text', ['plain-secret-text'])).toBe('[REDACTED]');
  });

  it('does not match secret-field text inside JSON string literals', () => {
    const samples = [
      '{"message":"api_key:","api_key":null}',
      JSON.stringify({ api_key: 'secret-123', nested: { message: 'token: "x"', api_key: null } }),
    ];
    for (const input of samples) {
      const output = redactSecrets(input, []);
      expect(() => JSON.parse(output)).not.toThrow();
      expect(output).not.toContain('secret-123');
    }
    expect(JSON.parse(redactSecrets(samples[0]!, []))).toEqual({ message: 'api_key:', api_key: null });
    expect(JSON.parse(redactSecrets(samples[1]!, []))).toEqual({
      api_key: '[REDACTED]', nested: { message: 'token: "x"', api_key: null },
    });
    expect(redactSecrets('api_key=val', [])).toBe('api_key=[REDACTED]');
    expect(redactSecrets('api_key: "val"', [])).toBe('api_key: "[REDACTED]"');
    expect(redactSecrets("api_key: 'val'", [])).toBe("api_key: '[REDACTED]'");
  });

  it('preserves JSON escapes when a secret follows a decoded newline', () => {
    const secret = 'n-secret-123';
    const output = redactSecrets('{"message":"line1\\n-secret-123","api_key":null}', [secret]);
    expect(() => JSON.parse(output)).not.toThrow();
    expect(output).not.toContain('\\[REDACTED]');
    expect(JSON.parse(output)).toEqual({ message: 'line1\n[REDACTED]', api_key: null });

    const fieldOutput = redactSecrets('{"message":"line1\\n-secret-123","api_key":"n-secret-123"}', [secret]);
    expect(() => JSON.parse(fieldOutput)).not.toThrow();
    expect(JSON.parse(fieldOutput)).toEqual({ message: 'line1\n[REDACTED]', api_key: '[REDACTED]' });
  });

  it('redacts key=val text inside decoded JSON strings without breaking escaping', () => {
    const output = redactSecrets(JSON.stringify({ message: 'line1\napi_key=plain-secret' }), []);
    expect(() => JSON.parse(output)).not.toThrow();
    expect(JSON.parse(output)).toEqual({ message: 'line1\napi_key=[REDACTED]' });
  });

  it('collects non-empty key file contents only for redaction', () => {
    const secrets = collectRouteSecrets({ keyPaths });
    expect(secrets.sort()).toEqual([...ALL_FAKE_SECRETS].sort());

    writeFileSync(keyPaths.deepseek, '   \n', 'utf8');
    expect(collectRouteSecrets({ keyPaths })).toHaveLength(3);

    unlinkSync(keyPaths.ollama);
    expect(collectRouteSecrets({ keyPaths })).toHaveLength(2);
  });
});

describe('run-ab autoRoute integration', () => {
  it('attaches route metadata to dsh invocations without touching args or key material', () => {
    const stateFile = join(tmpDir, 'invocation-default-state.txt');
    const autoInvocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
    });

    expect(autoInvocation.route).toEqual({ route: 'opencode-1', window: 'offpeak', hour: 7 });
    expect(autoInvocation.args).toEqual(['--profile', 'headless', '--json', '-']);
    expect(existsSync(stateFile)).toBe(false);

    const serialized = JSON.stringify(autoInvocation);
    for (const secret of ALL_FAKE_SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    for (const keyPath of Object.values(keyPaths)) {
      expect(serialized).not.toContain(keyPath);
    }

    const plainInvocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      armDir: '/tmp/route-sample-ctrl',
    });
    expect(plainInvocation.route).toBeUndefined();
    expect(plainInvocation.args).toEqual(['--profile', 'headless', '--json', '-']);
  });

  it('applies the same route overlay to both arms and builds provider env out-of-band', () => {
    const stateFile = join(tmpDir, 'invocation-rotation.txt');
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile, commitRotation: false,
    });
    const routeOverlayPaths = {
      'opencode-1': join(tmpDir, 'opencode-1.yml'),
      'opencode-2': join(tmpDir, 'opencode-2.yml'),
    };
    writeFileSync(routeOverlayPaths['opencode-1'], 'model: fake-1\n');
    writeFileSync(routeOverlayPaths['opencode-2'], 'model: fake-2\n');
    const workbenchPatch = join(tmpDir, 'cordis.patch.yml');
    writeFileSync(workbenchPatch, 'plugins: []\n');
    const control = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      routeSelection: selection, routeOverlayPaths, routeStateFile: stateFile,
    });
    const treatment = buildArmInvocation(SAMPLE_TASK, 'treatment', 'dsh', {
      routeSelection: selection, routeOverlayPaths, routeStateFile: stateFile, patchPath: workbenchPatch,
    });
    expect(control.args).toEqual([
      '--profile', 'headless', '--patch', routeOverlayPaths['opencode-1'], '--json', '-',
    ]);
    expect(treatment.args).toEqual([
      '--profile', 'headless', '--patch', workbenchPatch,
      '--patch', routeOverlayPaths['opencode-1'], '--json', '-',
    ]);
    const env = buildRouteEnvironment('opencode-1', selection.window, { keyPaths });
    expect(env.DSH_ROUTE_ID).toBe('opencode-1');
    expect(env.DSH_ROUTE_WINDOW).toBe('offpeak');
    expect(env.DSH_ROUTE_PROVIDER).toBe('opencode-1');
    expect(env.OPENAI_API_KEY).toBe(FAKE_SECRETS['opencode-1']);
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(JSON.stringify(control)).not.toContain(FAKE_SECRETS['opencode-1']);

    const previousPatches = process.env.DSC_PATCHES;
    process.env.DSC_PATCHES = tmpDir;
    try {
      const autoOverlay = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
        routeSelection: selection, routeStateFile: stateFile,
      });
      expect(autoOverlay.args).toContain(routeOverlayPaths['opencode-1']);
    } finally {
      if (previousPatches === undefined) delete process.env.DSC_PATCHES;
      else process.env.DSC_PATCHES = previousPatches;
    }
  });

  it('rejects an auto route with neither a deployed overlay nor a non-empty key', () => {
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, commitRotation: false,
    });
    for (const route of ROUTE_IDS) unlinkSync(keyPaths[route]);
    const savedPatches = process.env.DSC_PATCHES;
    delete process.env.DSC_PATCHES;
    try {
      expect(() => buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
        autoRoute: true,
        routeSelection: selection,
        routeNow: utc8(2026, 11, 5, 7, 0),
        routeKeyPaths: keyPaths,
        routeStateFile: join(tmpDir, 'unconfigured-state.txt'),
      })).toThrow(/ROUTE_UNCONFIGURED/);
    } finally {
      if (savedPatches === undefined) delete process.env.DSC_PATCHES;
      else process.env.DSC_PATCHES = savedPatches;
    }
  });

  it('accepts a deployed overlay when the selected route has no key file', () => {
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, commitRotation: false,
    });
    unlinkSync(keyPaths[selection.route]);
    const overlay = join(tmpDir, selection.route + '.yml');
    writeFileSync(overlay, 'model: fake\n', 'utf8');
    const invocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      routeSelection: selection,
      routeKeyPaths: keyPaths,
      routeOverlayPaths: { [selection.route]: overlay },
    });
    expect(invocation.args).toContain(overlay);
  });

  it('marks a silent SIGTERM exit as timed out', async () => {
    const result = await spawnCliWithPrompt(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      tmpDir,
      {},
      '',
      20,
    );
    expect(result.timedOut).toBe(true);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('executes an overlay-only auto route without any provider key file', async () => {
    for (const route of ROUTE_IDS) unlinkSync(keyPaths[route]);
    const routeOverlayPaths = {
      'opencode-1': join(tmpDir, 'opencode-1.yml'),
      'opencode-2': join(tmpDir, 'opencode-2.yml'),
    };
    for (const route of ['opencode-1', 'opencode-2'] as const) {
      writeFileSync(routeOverlayPaths[route], 'model: fake\n');
    }
    const result = await executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: join(tmpDir, 'overlay-only-state.txt'),
      routeOverlayPaths,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      spawnCli: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    expect(result.invocation.route?.route).toBe('opencode-1');
    expect(result.invocation.args).toContain(routeOverlayPaths['opencode-1']);
  });

  it('wraps direct executeArmCli auto routing in timeout fallback and merges dynamic secrets', async () => {
    const stateFile = join(tmpDir, 'direct-timeout-state.txt');
    const dynamicSecret = 'fake-dynamic-opencode-key-2-zzzz';
    const calls: string[] = [];
    const result = await executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      spawnCli: async (_bin, _args, _cwd, env) => {
        const route = env?.DSH_ROUTE_ID ?? 'missing';
        calls.push(route);
        if (route === 'opencode-1') {
          writeFileSync(keyPaths['opencode-2'], dynamicSecret, 'utf8');
          return { exitCode: 0, stdout: FAKE_SECRETS['opencode-1'], stderr: '', timedOut: true };
        }
        return { exitCode: 0, stdout: dynamicSecret, stderr: '', timedOut: false };
      },
    });
    expect(calls).toEqual(['opencode-1', 'opencode-2']);
    expect(result.invocation.route?.route).toBe('opencode-2');
    expect(result.cliRes.stdout).toBe('[REDACTED]');
    expect(result.secrets).toContain(dynamicSecret);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:1');
  });

  it('reserves distinct pair members for concurrent direct auto-route batches', async () => {
    const stateFile = join(tmpDir, 'direct-concurrent-state.txt');
    const runBatch = () => executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      spawnCli: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    const results = await Promise.all([runBatch(), runBatch()]);
    expect(results.map((result) => result.invocation.route?.route).sort())
      .toEqual(['opencode-1', 'opencode-2']);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:0');
    expect(existsSync(stateFile + '.lock.d')).toBe(false);
  });

  it('uses a valid key when an explicit route overlay path is stale', async () => {
    const stateFile = join(tmpDir, 'stale-overlay-state.txt');
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile, commitRotation: false,
    });
    const routeOverlayPaths = { 'opencode-1': join(tmpDir, 'missing-overlay.yml') };
    const invocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      routeSelection: selection, routeKeyPaths: keyPaths, routeOverlayPaths,
    });
    expect(invocation.route?.route).toBe('opencode-1');
    expect(invocation.args).not.toContain('--patch');

    const calls: string[] = [];
    const result = await executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      routeKeyPaths: keyPaths, routeStateFile: stateFile, routeOverlayPaths,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      routeSelection: selection,
      spawnCli: async (_bin, _args, _cwd, env) => {
        calls.push(env?.DSH_ROUTE_ID ?? 'missing');
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    });
    expect(calls).toEqual(['opencode-1']);
    expect(result.cliRes.stdout).toBe('ok');
  });

  it('falls back on timeout for an explicit selection without autoRoute', async () => {
    const stateFile = join(tmpDir, 'explicit-selection-timeout.txt');
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile, commitRotation: false,
    });
    const calls: string[] = [];
    const result = await executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      routeKeyPaths: keyPaths, routeStateFile: stateFile,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      routeSelection: selection,
      spawnCli: async (_bin, _args, _cwd, env) => {
        const route = env?.DSH_ROUTE_ID ?? 'missing';
        calls.push(route);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: route === 'opencode-1' };
      },
    });
    expect(calls).toEqual(['opencode-1', 'opencode-2']);
    expect(result.invocation.route?.route).toBe('opencode-2');
  });

  it('retries a silent timeout through route fallback and merges attempt secrets', async () => {
    const stateFile = join(tmpDir, 'timeout-fallback-state.txt');
    const selection = selectCostAwareRoute({
      now: utc8(2026, 11, 5, 7, 0), keyPaths, stateFile, commitRotation: false,
    });
    const calls: string[] = [];
    const result = await executeArmCli(SAMPLE_TASK, 'control', 'dsh', {
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
    }, {
      armDir: tmpDir,
      dshHome: join(tmpDir, 'dsh-home'),
      routeSelection: selection,
      secrets: [FAKE_SECRETS['opencode-1']],
      spawnCli: async (_bin, _args, _cwd, env) => {
        const route = env?.DSH_ROUTE_ID ?? 'missing';
        calls.push(route);
        if (route === 'opencode-1') return { exitCode: 0, stdout: '', stderr: '', timedOut: true };
        return { exitCode: 0, stdout: FAKE_SECRETS['opencode-2'], stderr: '', timedOut: false };
      },
    });
    expect(calls).toEqual(['opencode-1', 'opencode-2']);
    expect(result.invocation.route?.route).toBe('opencode-2');
    expect(result.cliRes.stdout).toBe('[REDACTED]');
    expect(result.secrets).toContain(FAKE_SECRETS['opencode-2']);
  });

  it('reserves distinct pair members for concurrent runPairedAb auto-route batches', async () => {
    const stateFile = join(tmpDir, 'paired-concurrent-state.txt');
    const workbenchPatch = join(tmpDir, 'cordis.patch.yml');
    writeFileSync(workbenchPatch, 'plugins: []\n');
    const runBatch = () => runPairedAb({
      taskId: 'biz-payment-ledger',
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
      patchPath: workbenchPatch,
      keepWorkdirs: true,
      spawnCli: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    const reports = await Promise.all([runBatch(), runBatch()]);
    expect(reports.map((report) => report.route?.route).sort()).toEqual(['opencode-1', 'opencode-2']);
    expect(readFileSync(stateFile, 'utf8')).toContain('opencode-1,opencode-2:0');
    expect(existsSync(stateFile + '.lock.d')).toBe(false);
  });

  it('falls back in the real CLI wiring and redacts events and returned output', async () => {
    const stateFile = join(tmpDir, 'execution-rotation.txt');
    const routeOverlayPaths = {
      'opencode-1': join(tmpDir, 'opencode-1.yml'),
      'opencode-2': join(tmpDir, 'opencode-2.yml'),
    };
    for (const route of ['opencode-1', 'opencode-2'] as const) {
      writeFileSync(routeOverlayPaths[route], 'model: fake\n');
    }
    const workbenchPatch = join(tmpDir, 'cordis.patch.yml');
    writeFileSync(workbenchPatch, 'plugins: []\n');
    const calls: Array<{ route: string; args: readonly string[]; key?: string }> = [];
    const report = await runPairedAb({
      taskId: 'biz-payment-ledger',
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
      routeOverlayPaths,
      patchPath: workbenchPatch,
      keepWorkdirs: true,
      outputDir: join(tmpDir, 'reports'),
      spawnCli: async (_bin, args, _cwd, env) => {
        const route = env?.DSH_ROUTE_ID ?? 'missing';
        calls.push({ route, args, key: env?.OPENAI_API_KEY });
        const secret = FAKE_SECRETS[route as RouteId] ?? 'fake-fallback';
        const payload = secret + ' ' + JSON.stringify(secret).slice(1, -1);
        if (route === 'opencode-1') {
          return { exitCode: 1, stdout: '429 ' + payload, stderr: 'rate limit ' + payload };
        }
        return { exitCode: 0, stdout: 'ok ' + payload, stderr: payload };
      },
    });
    expect(calls.map((call) => call.route)).toEqual([
      'opencode-1', 'opencode-1', 'opencode-2', 'opencode-2',
    ]);
    for (const call of calls) {
      expect(call.args).toContain(routeOverlayPaths[call.route as 'opencode-1' | 'opencode-2']);
      expect(JSON.stringify(call.args)).not.toContain(call.key);
    }
    expect(report.route?.route).toBe('opencode-2');
    expect(report.control.route?.route).toBe('opencode-2');
    expect(report.treatment.route?.route).toBe('opencode-2');
    const outputs = [
      report.markdown,
      report.control.verifyOutput,
      report.treatment.verifyOutput,
      readFileSync(join(report.control.workDir, '..', 'events.jsonl'), 'utf8'),
      readFileSync(join(report.treatment.workDir, '..', 'events.jsonl'), 'utf8'),
    ].join('\n');
    for (const secret of ALL_FAKE_SECRETS) {
      expect(outputs).not.toContain(secret);
      expect(outputs).not.toContain(JSON.stringify(secret).slice(1, -1));
      expect(outputs).not.toContain(encodeURIComponent(secret));
    }
    expect(outputs).toContain('[REDACTED]');
  });

  it('redacts runtime-only key material from the outer paired failure', async () => {
    const stateFile = join(tmpDir, 'paired-runtime-secret-state.txt');
    const workbenchPatch = join(tmpDir, 'cordis.patch.yml');
    writeFileSync(workbenchPatch, 'plugins: []\n');
    const dynamicSecret = 'fake-runtime-only-key-7777';
    const outcome = await runPairedAb({
      taskId: 'biz-payment-ledger',
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
      patchPath: workbenchPatch,
      spawnCli: async () => {
        writeFileSync(keyPaths['opencode-2'], dynamicSecret, 'utf8');
        return { exitCode: 1, stdout: '503 ' + dynamicSecret, stderr: dynamicSecret };
      },
    }).then(() => undefined, (reason: unknown) => reason);
    expect(outcome).toBeInstanceOf(RouteFallbackError);
    const message = (outcome as Error).message;
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain(dynamicSecret);
  });

  it('redacts post-arm key reads from the outer paired failure', async () => {
    const stateFile = join(tmpDir, 'paired-post-arm-secret-state.txt');
    const workbenchPatch = join(tmpDir, 'cordis.patch.yml');
    writeFileSync(workbenchPatch, 'plugins: []\n');
    // ETIMEDOUT makes the raw post-arm filesystem failure retryable, while the
    // secret in the session directory name must still be registered externally.
    const dynamicSecret = 'fake-post-arm-secret-ETIMEDOUT-8888';
    const outcome = await runPairedAb({
      taskId: 'biz-payment-ledger',
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
      routeStateFile: stateFile,
      patchPath: workbenchPatch,
      spawnCli: async (_bin, _args, _cwd, env) => {
        writeFileSync(keyPaths['opencode-1'], dynamicSecret, 'utf8');
        const sessionDir = join(env!.DSH_HOME!, 'sessions', dynamicSecret);
        mkdirSync(sessionDir, { recursive: true });
        symlinkSync(join(tmpDir, 'missing-session-target'), join(sessionDir, 'session.v4.jsonl'));
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    }).then(() => undefined, (reason: unknown) => reason);
    expect(outcome).toBeInstanceOf(RouteFallbackError);
    const message = (outcome as Error).message;
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain(dynamicSecret);
  });

  it('requires explicit timezone offsets for --route-now', () => {
    expect(parseCliArgs(['--task', 'sample', '--route-now', '2026-12-05T07:00:00Z']).routeNow?.toISOString())
      .toBe('2026-12-05T07:00:00.000Z');
    expect(parseCliArgs(['--task', 'sample', '--route-now', '2026-12-05T15:00:00+08:00']).routeNow?.toISOString())
      .toBe('2026-12-05T07:00:00.000Z');
    expect(() => parseCliArgs(['--task', 'sample', '--route-now', '2026-12-05T07:00:00']))
      .toThrow(/explicit timezone offset/);
    expect(() => parseCliArgs(['--task', 'sample', '--route-now', 'not-a-dateZ']))
      .toThrow(/invalid --route-now/);
    expect(() => parseCliArgs(['--task', 'sample', '--route-now']))
      .toThrow(/requires a timestamp value/);
    expect(() => parseCliArgs(['--task', 'sample', '--route-now', '--auto-route']))
      .toThrow(/requires a timestamp value/);
    for (const invalid of ['2026-02-30T07:00:00Z', '2026-04-31T07:00:00Z', '2026-13-01T07:00:00Z', '2026-01-01T24:00:00Z']) {
      expect(() => parseCliArgs(['--task', 'sample', '--route-now', invalid]))
        .toThrow(/invalid --route-now/);
    }
    expect(parseCliArgs(['--task', 'sample', '--route-now', '2024-02-29T15:00:00+08:00']).routeNow?.toISOString())
      .toBe('2024-02-29T07:00:00.000Z');
    expect(() => parseCliArgs(['--task', 'sample', '--route-now', '2026-12-05T07:00:00+99:99']))
      .toThrow(/invalid --route-now/);
  });

  it('rejects unrecognized stray positional arguments', () => {
    expect(() => parseCliArgs([
      '--task', 'sample', '--route-now', '2026-12-05T07:00:00Z', 'extra-stray',
    ])).toThrow(/unexpected argument: extra-stray/);
    expect(() => parseCliArgs(['--task', 'sample', '--unknown-option']))
      .toThrow(/unexpected argument: --unknown-option/);
  });

  it('keeps treatment patch fail-fast and leaves codex route-free', () => {
    expect(() =>
      buildArmInvocation(SAMPLE_TASK, 'treatment', 'dsh', {
        autoRoute: true,
        routeNow: utc8(2026, 11, 5, 7, 0),
        routeKeyPaths: keyPaths,
        patchPath: join(tmpDir, 'missing-cordis.patch.yml'),
      }),
    ).toThrow(/cordis\.patch\.yml/);

    const codexInvocation = buildArmInvocation(SAMPLE_TASK, 'control', 'codex', {
      allowCodexBaseline: true,
      autoRoute: true,
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeKeyPaths: keyPaths,
    });
    expect(codexInvocation.route).toBeUndefined();
    expect(codexInvocation.args).toContain('--json');
  });

  it('uses a pre-selected route instead of re-resolving it', () => {
    const selection = selectCostAwareRoute({ now: utc8(2026, 11, 5, 21, 0), keyPaths });
    expect(selection.route).toBe('opencode-1');

    const invocation = buildArmInvocation(SAMPLE_TASK, 'control', 'dsh', {
      routeNow: utc8(2026, 11, 5, 7, 0),
      routeSelection: selection,
      routeKeyPaths: keyPaths,
    });
    expect(invocation.route).toEqual({ route: 'opencode-1', window: 'ollama_peak_night', hour: 21 });
    expect(invocation.args).toEqual(['--profile', 'headless', '--json', '-']);
  });
});

describe('renderPairedAbMarkdown route row', () => {
  const baseTrajectory: TrajectoryReport = {
    sourceFormat: 'dsh',
    exploreBeforeEdit: { passed: true, exploreCallsBeforeFirstEdit: 2, editToolsFound: 1 },
    wastedCallRate: 0,
    totalToolCalls: 2,
    toolCounts: { read: 1 },
    duplicateCalls: 0,
    errorCalls: 0,
    maxToolsPerTurn: 1,
    exceedsToolBudget: false,
    prefixCache: {
      cachedInputTokens: 0,
      totalInputTokens: 0,
      hitRate: 0,
      nonCompactionReplaceCount: 0,
    },
    toolOutputBytes: { p95: 0, max: 0, over16KiBCount: 0 },
    gate: { attempts: 1, firstPass: true, healedWithinLimit: false, escalated: false, k3UnknownCount: 0 },
    architecture: {
      snapshotsCount: 0,
      latestFindingsTotal: 0,
      undeclaredCount: 0,
      cycleCount: 0,
      noteCount: 0,
      staleNoteCount: 0,
    },
  };

  function makeOutcome(arm: 'control' | 'treatment', route?: RouteMetadata): ArmOutcome {
    return {
      arm,
      workDir: '/tmp/' + arm + '-work',
      dshHome: '/tmp/' + arm + '-home',
      runner: 'dsh',
      exitCode: 0,
      durationMs: 100,
      smokePassed: true,
      verifyPassed: true,
      verifyOutput: '',
      diffBytes: 0,
      workbenchPatchPath: null,
      workbenchToolCalls: 0,
      trajectory: baseTrajectory,
      route,
    };
  }

  it('adds the route row only when route metadata exists', () => {
    const sharedRoute: RouteMetadata = { route: 'opencode-1', window: 'offpeak', hour: 7 };
    const markdown = renderPairedAbMarkdown(
      SAMPLE_TASK,
      makeOutcome('control', sharedRoute),
      makeOutcome('treatment', sharedRoute),
    );

    expect(markdown).toContain(
      '- **Route (UTC+8 window)**: control opencode-1 (offpeak, h=7); treatment opencode-1 (offpeak, h=7)',
    );
    expect(markdown).toContain('| Workbench Patch | none | none |');
    expect(markdown).toContain('| Workbench Tool Calls | 0 | 0 |');
    expect(markdown.indexOf('- **Route (UTC+8 window)**')).toBeGreaterThan(
      markdown.indexOf('**Runner**'),
    );
    expect(markdown.indexOf('- **Route (UTC+8 window)**')).toBeLessThan(markdown.indexOf('| Metric |'));

    const plainMarkdown = renderPairedAbMarkdown(
      SAMPLE_TASK,
      makeOutcome('control'),
      makeOutcome('treatment'),
    );
    expect(plainMarkdown).not.toContain('Route (UTC+8 window)');
    expect(plainMarkdown).toContain('| Workbench Patch | none | none |');
  });
});
