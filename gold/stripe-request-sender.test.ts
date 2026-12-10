import { describe, expect, it } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const WORKSPACE = process.cwd();
const { RequestSender } = await import(pathToFileURL(join(WORKSPACE, 'src/RequestSender.ts')).href);
const { HttpClient, HttpClientResponse } = await import(pathToFileURL(join(WORKSPACE, 'src/net/HttpClient.ts')).href);
const { NodePlatformFunctions } = await import(pathToFileURL(join(WORKSPACE, 'src/platform/NodePlatformFunctions.ts')).href);
const { StripeError } = await import(pathToFileURL(join(WORKSPACE, 'src/Error.ts')).href);

class FakeResponse extends HttpClientResponse {
  private readonly _body: string;
  constructor(statusCode: number, headers: Record<string, string>, body: string) {
    super(statusCode, headers);
    this._body = body;
  }
  getRawResponse(): unknown {
    return this;
  }
  toStream(streamCompleteCallback: () => void): unknown {
    streamCompleteCallback();
    return null;
  }
  toJSON(): Promise<any> {
    return Promise.resolve(JSON.parse(this._body));
  }
}

interface RecordedAttempt {
  method: string;
  path: string;
  headers: Record<string, unknown>;
}

function makeFakeStripe(
  handler: (attempt: RecordedAttempt, index: number) => Promise<any>,
  opts: { maxNetworkRetries?: number; authenticator?: ((req: any) => Promise<void>) | null } = {},
) {
  const attempts: RecordedAttempt[] = [];
  const pf = new NodePlatformFunctions();
  const emitter = pf.createEmitter();
  const maxRetries = opts.maxNetworkRetries ?? 0;

  const httpClient = {
    makeRequest(
      _host: string,
      _port: string,
      path: string,
      method: string,
      headers: Record<string, unknown>,
    ) {
      const rec: RecordedAttempt = { method, path, headers: { ...headers } };
      attempts.push(rec);
      return handler(rec, attempts.length - 1);
    },
  };

  const fields: Record<string, unknown> = {
    host: 'api.stripe.com',
    port: '443',
    protocol: 'https',
    timeout: 5000,
    version: '2025-01-01',
    httpClient,
  };

  const stripe: any = {
    _platformFunctions: pf,
    _emitter: emitter,
    _authenticator:
      opts.authenticator === undefined
        ? async (req: any) => {
            req.headers.Authorization = 'Bearer sk_test_fake';
          }
        : opts.authenticator,
    _prevRequestMetrics: [],
    _enableTelemetry: false,
    _appInfo: null,
    getApiField: (k: string) => fields[k],
    getConstant: (k: string) => (k === 'PACKAGE_VERSION' ? '0.0.0-test' : undefined),
    getClientUserAgent: (cb: (ua: string) => void) => cb('{}'),
    getMaxNetworkRetries: () => maxRetries,
    getInitialNetworkRetryDelay: () => 0.001,
    getMaxNetworkRetryDelay: () => 0.002,
    getTelemetryEnabled: () => false,
    getEmitEventBodiesEnabled: () => false,
  };

  return { stripe, attempts, sender: new RequestSender(stripe, 2) };
}

function sendOnce(
  sender: any,
  method: string,
  path: string,
  data: Record<string, unknown> | null,
  options: Record<string, unknown> = {},
  authenticator: ((req: any) => Promise<void>) | null = null,
): Promise<{ err: any; res: any; callbackCalls: number }> {
  return new Promise((resolve) => {
    let callbackCalls = 0;
    const timer = setTimeout(() => {
      resolve({ err: new Error('GOLD_TIMEOUT: callback was never invoked'), res: null, callbackCalls });
    }, 1500);
    sender._request(
      method,
      null,
      path,
      data,
      authenticator,
      options,
      [],
      (err: any, res: any) => {
        callbackCalls += 1;
        clearTimeout(timer);
        // Let a microtask pass to verify callback is only invoked once
        setTimeout(() => resolve({ err, res, callbackCalls }), 10);
      },
    );
  });
}

describe('stripe-request-sender gold: idempotency, retries & auth failure contract', () => {
  it('baseline: POST retries once on ECONNRESET even when maxNetworkRetries=0 with identical Idempotency-Key', async () => {
    const { sender, attempts } = makeFakeStripe(
      async (_attempt, idx) => {
        if (idx === 0) {
          const e: any = new Error('socket hang up');
          e.code = 'ECONNRESET';
          throw e;
        }
        return new FakeResponse(200, { 'request-id': 'req_ok_1' }, JSON.stringify({ id: 'ch_1' }));
      },
      { maxNetworkRetries: 0 },
    );

    const { err, res, callbackCalls } = await sendOnce(sender, 'POST', '/v1/charges', { amount: 100 });
    expect(err).toBeNull();
    expect(res.id).toBe('ch_1');
    expect(callbackCalls).toBe(1);
    expect(attempts.length).toBe(2);

    const k0 = attempts[0]!.headers['Idempotency-Key'];
    const k1 = attempts[1]!.headers['Idempotency-Key'];
    expect(typeof k0).toBe('string');
    expect(k0).toBe(k1);
  });

  it('baseline: two independent POST requests get distinct automatic keys and lowercase user idempotency-key overrides without duplication', async () => {
    const { sender, attempts } = makeFakeStripe(
      async () => new FakeResponse(200, { 'request-id': 'req_ok_2' }, JSON.stringify({ id: 'ch_2' })),
      { maxNetworkRetries: 0 },
    );

    await sendOnce(sender, 'POST', '/v1/charges', { amount: 100 });
    await sendOnce(sender, 'POST', '/v1/charges', { amount: 200 });
    expect(attempts[0]!.headers['Idempotency-Key']).not.toBe(attempts[1]!.headers['Idempotency-Key']);

    await sendOnce(sender, 'POST', '/v1/charges', { amount: 300 }, {
      headers: { 'idempotency-key': 'user-custom-key-42' },
    });
    const hdrs = attempts[2]!.headers;
    const idemKeys = Object.keys(hdrs).filter((k) => k.toLowerCase() === 'idempotency-key');
    expect(idemKeys).toEqual(['Idempotency-Key']);
    expect(hdrs['Idempotency-Key']).toBe('user-custom-key-42');
  });

  it('baseline: maxNetworkRetries=0 does NOT retry non-connection-closed errors (500 / ETIMEDOUT)', async () => {
    const { sender, attempts } = makeFakeStripe(
      async () => new FakeResponse(500, { 'request-id': 'req_500' }, JSON.stringify({ error: { type: 'api_error', message: 'boom' } })),
      { maxNetworkRetries: 0 },
    );

    const { err } = await sendOnce(sender, 'POST', '/v1/charges', { amount: 100 });
    expect(err).toBeTruthy();
    expect(attempts.length).toBe(1);
  });

  it('new contract: async authenticator rejection invokes callback exactly once with StripeError and 0 transport attempts (no hang / no unhandled rejection)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { sender, attempts } = makeFakeStripe(
        async () => new FakeResponse(200, {}, JSON.stringify({ id: 'should_not_run' })),
        {
          maxNetworkRetries: 2,
          authenticator: async () => {
            throw new Error('oauth_token_expired');
          },
        },
      );

      const { err, res, callbackCalls } = await sendOnce(sender, 'POST', '/v1/charges', { amount: 500 });
      expect(callbackCalls).toBe(1);
      expect(attempts.length).toBe(0);
      expect(res).toBeUndefined();
      expect(err).toBeInstanceOf(StripeError);
      expect(String(err.message)).toContain('Unable to authenticate');
      expect(unhandled.length).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('new contract: missing authenticator invokes callback exactly once with StripeError and 0 transport attempts instead of throwing synchronously', async () => {
    const { sender, attempts } = makeFakeStripe(
      async () => new FakeResponse(200, {}, JSON.stringify({ id: 'should_not_run' })),
      { maxNetworkRetries: 0, authenticator: null },
    );

    const { err, callbackCalls } = await sendOnce(sender, 'POST', '/v1/charges', { amount: 500 }, {}, null);
    expect(callbackCalls).toBe(1);
    expect(attempts.length).toBe(0);
    expect(err).toBeInstanceOf(StripeError);
  });
});
