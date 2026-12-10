import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const WORKSPACE = process.cwd();
const STAGE = Number(process.env.GOLD_STAGE ?? '1');

const qcMod = await import(pathToFileURL(join(WORKSPACE, 'packages/query-core/src/index.ts')).href);
const { QueryClient, QueryObserver, onlineManager, timeoutManager } = qcMod;

interface ScheduledTimer {
  id: number;
  runAt: number;
  delay: number;
  cb: () => void;
  cleared: boolean;
}

class ControlledClock {
  now = 0;
  private nextId = 1;
  timers = new Map<number, ScheduledTimer>();

  provider() {
    return {
      setTimeout: (cb: () => void, delay: number) => {
        const id = this.nextId++;
        this.timers.set(id, { id, runAt: this.now + Math.max(0, delay), delay, cb, cleared: false });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id: unknown) => {
        const t = this.timers.get(Number(id));
        if (t) {
          t.cleared = true;
          this.timers.delete(Number(id));
        }
      },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
  }

  activeRetryTimers(maxGcDelay = 10_000): ScheduledTimer[] {
    return [...this.timers.values()].filter((t) => !t.cleared && t.delay <= maxGcDelay);
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    while (true) {
      const due = [...this.timers.values()]
        .filter((t) => !t.cleared && t.runAt <= target)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
      if (due.length === 0) break;
      const next = due[0]!;
      this.now = next.runAt;
      this.timers.delete(next.id);
      next.cb();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = target;
    await Promise.resolve();
    await Promise.resolve();
  }
}

async function flushMicrotasks(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe('fe-tanstack-query gold: observer retry cancellation lifecycle', () => {
  let clock: ControlledClock;
  let client: any;

  beforeEach(() => {
    clock = new ControlledClock();
    timeoutManager.setTimeoutProvider(clock.provider());
    onlineManager.setOnline(true);
    client = new QueryClient({
      defaultOptions: {
        queries: {
          gcTime: 60_000,
          retry: 3,
          retryDelay: 1000,
        },
      },
    });
  });

  afterEach(() => {
    client.clear();
    onlineManager.setOnline(true);
    timeoutManager.setTimeoutProvider({
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
  });

  it('baseline: two observers keep retrying when only one unsubscribes', async () => {
    let calls = 0;
    const opts = {
      queryKey: ['keep-retry'],
      queryFn: async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient');
        return 'ok-after-retry';
      },
      retry: 2,
      retryDelay: 500,
    };

    const obs1 = new QueryObserver(client, opts);
    const obs2 = new QueryObserver(client, opts);
    const unsub1 = obs1.subscribe(() => {});
    const unsub2 = obs2.subscribe(() => {});
    await flushMicrotasks();
    expect(calls).toBe(1);

    // One leaves, one remains -> retry MUST continue!
    unsub1();
    await clock.advance(500);
    await flushMicrotasks();
    expect(calls).toBe(2);
    expect(client.getQueryData(['keep-retry'])).toBe('ok-after-retry');
    unsub2();
  });

  it('Stage 1: last observer unsubscribing during retry wait immediately clears retry timer and stops further fetches', async () => {
    let calls = 0;
    const opts = {
      queryKey: ['cancel-wait'],
      queryFn: async () => {
        calls += 1;
        throw new Error(`fail-${calls}`);
      },
      retry: 3,
      retryDelay: 1000,
    };

    const obs = new QueryObserver(client, opts);
    const unsub = obs.subscribe(() => {});
    await flushMicrotasks();
    expect(calls).toBe(1);
    expect(clock.activeRetryTimers().length).toBe(1);

    const query = client.getQueryCache().find({ queryKey: ['cancel-wait'] });
    const settled = Promise.resolve(query.promise).then(
      () => 'resolved',
      () => 'rejected',
    );

    // Last observer unsubscribes while waiting in retryDelay
    unsub();
    await flushMicrotasks();

    // Retry timer MUST be cleared immediately (0 active retry timers, GC timer at 60_000 is separate)
    expect(clock.activeRetryTimers().length).toBe(0);

    // Advancing clock must NOT trigger another fetch
    await clock.advance(5000);
    await flushMicrotasks();
    expect(calls).toBe(1);
    expect(await settled).toBe('rejected');
  });

  it('Stage 1: in-flight fetch reading signal cancels on last unsubscribe, while non-signal fetch still caches', async () => {
    let aborted = false;
    let resolveNoSig!: (v: string) => void;

    const obsSig = new QueryObserver(client, {
      queryKey: ['sig-aware'],
      queryFn: ({ signal }: any) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
      retry: 0,
    });
    const unsubSig = obsSig.subscribe(() => {});
    await flushMicrotasks();
    unsubSig();
    await flushMicrotasks();
    expect(aborted).toBe(true);

    const obsNoSig = new QueryObserver(client, {
      queryKey: ['no-sig'],
      queryFn: () =>
        new Promise<string>((resolve) => {
          resolveNoSig = resolve;
        }),
      retry: 0,
    });
    const unsubNoSig = obsNoSig.subscribe(() => {});
    await flushMicrotasks();
    unsubNoSig();
    resolveNoSig('cached-result');
    await flushMicrotasks();
    expect(client.getQueryData(['no-sig'])).toBe('cached-result');
  });

  if (STAGE >= 2) {
    it('Stage 2: retryCancelGraceMs preserves retry count on resubscribe within grace window and cancels after expiry', async () => {
      let calls = 0;
      const opts: any = {
        queryKey: ['grace-resub'],
        queryFn: async () => {
          calls += 1;
          if (calls <= 2) throw new Error(`fail-${calls}`);
          return 'recovered';
        },
        retry: 3,
        retryDelay: 1000,
        retryCancelGraceMs: 400,
      };

      const obs1 = new QueryObserver(client, opts);
      const unsub1 = obs1.subscribe(() => {});
      await flushMicrotasks();
      expect(calls).toBe(1);

      // Unsubscribe, advance 250ms (< 400ms grace), resubscribe -> must keep the SAME retry cycle alive!
      unsub1();
      await clock.advance(250);
      expect(clock.activeRetryTimers().length).toBeGreaterThanOrEqual(1);
      const obs2 = new QueryObserver(client, opts);
      const unsub2 = obs2.subscribe(() => {});
      await flushMicrotasks();
      // Must NOT immediately trigger a fresh fetch at t=250ms; retry #1 is still scheduled for t=1000ms!
      expect(calls).toBe(1);
      expect(client.getQueryCache().find({ queryKey: ['grace-resub'] })?.state.fetchFailureCount).toBe(1);
      await clock.advance(800); // total 1050ms -> original retry #1 fires
      await flushMicrotasks();
      expect(calls).toBe(2);

      // Now unsubscribe and let grace expire (> 400ms) -> must cancel before retry #2
      unsub2();
      await clock.advance(450);
      await flushMicrotasks();
      expect(clock.activeRetryTimers().length).toBe(0);
      await clock.advance(3000);
      await flushMicrotasks();
      expect(calls).toBe(2);
    });
  }

  if (STAGE >= 3) {
    it('Stage 3: offline freezes remaining retryCancelGraceMs without resetting, and destroy() cancels immediately', async () => {
      let calls = 0;
      const opts: any = {
        queryKey: ['grace-offline'],
        queryFn: async () => {
          calls += 1;
          throw new Error(`fail-${calls}`);
        },
        retry: 3,
        retryDelay: 2000,
        retryCancelGraceMs: 500,
        networkMode: 'online',
      };

      const obs = new QueryObserver(client, opts);
      const unsub = obs.subscribe(() => {});
      await flushMicrotasks();
      expect(calls).toBe(1);

      // Unsubscribe -> 500ms grace starts. Consume 200ms (300ms remaining), then go offline!
      unsub();
      await clock.advance(200);
      onlineManager.setOnline(false);
      await clock.advance(1000); // offline for 1000ms -> grace frozen, retry not cancelled yet

      // Back online: only 300ms should remain (NOT reset to 500ms!)
      onlineManager.setOnline(true);
      await clock.advance(250);
      // At +250ms online (50ms remaining), retry should still be pending if we resubscribe? No, advance 100ms more -> expired at 300ms!
      await clock.advance(100);
      await flushMicrotasks();
      expect(clock.activeRetryTimers().length).toBe(0);
      await clock.advance(5000);
      expect(calls).toBe(1);

      // destroy() immediately cancels even inside grace window while offline
      let destroyCalls = 0;
      const obsD = new QueryObserver(client, {
        queryKey: ['grace-destroy'],
        queryFn: async () => {
          destroyCalls += 1;
          throw new Error('fail');
        },
        retry: 3,
        retryDelay: 2000,
        retryCancelGraceMs: 1000,
      } as any);
      const unsubD = obsD.subscribe(() => {});
      await flushMicrotasks();
      expect(destroyCalls).toBe(1);
      unsubD();
      onlineManager.setOnline(false);
      const qD = client.getQueryCache().find({ queryKey: ['grace-destroy'] });
      qD.destroy();
      await flushMicrotasks();
      expect(clock.activeRetryTimers().length).toBe(0);
      onlineManager.setOnline(true);
      await clock.advance(5000);
      expect(destroyCalls).toBe(1);
    });
  }
});
