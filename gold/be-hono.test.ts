import { describe, expect, it } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const WORKSPACE = process.cwd();
const STAGE = Number(process.env.GOLD_STAGE ?? '1');

const honoMod = await import(pathToFileURL(join(WORKSPACE, 'src/index.ts')).href);
const httpExcMod = await import(pathToFileURL(join(WORKSPACE, 'src/http-exception.ts')).href);
const { Hono } = honoMod;
const { HTTPException } = httpExcMod;

describe('be-hono gold: preserved baseline & success semantics', () => {
  it('preserves multiple Set-Cookie headers independently on success', async () => {
    const app = new Hono();
    app.get('/cookies', (c: any) => {
      c.header('Set-Cookie', 'a=1; Path=/', { append: true });
      c.header('Set-Cookie', 'b=2; Path=/', { append: true });
      return c.text('ok');
    });
    const res = await app.request('/cookies');
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  it('HEAD returns empty body while preserving status and headers', async () => {
    const app = new Hono();
    app.get('/head-ok', (c: any) => {
      c.header('x-request-id', 'req-head');
      return c.text('body-should-strip');
    });
    const res = await app.request('/head-ok', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('req-head');
    expect(await res.text()).toBe('');
  });
});

describe('be-hono gold: Stage 1 unified error-header & late onError contract', () => {
  it('unifies single-handler and multi-handler prepared headers on plain Error and HTTPException', async () => {
    const app = new Hono();
    app.onError((err: Error, _c: any) => {
      if (err instanceof HTTPException) {
        return err.getResponse();
      }
      return new Response(`handled:${err.message}`, {
        status: 500,
        headers: { 'x-error-origin': 'onError' },
      });
    });

    // Single-handler plain error
    app.get('/single-err', (c: any) => {
      c.header('x-request-id', 'req-single');
      c.header('x-debug-trace', 'dbg-single');
      throw new Error('single-boom');
    });

    // Multi-handler (middleware + handler) plain error
    app.use('/multi-err', async (c: any, next: any) => {
      c.header('x-request-id', 'req-multi');
      c.header('x-debug-trace', 'dbg-multi');
      await next();
    });
    app.get('/multi-err', () => {
      throw new Error('multi-boom');
    });

    // Single-handler HTTPException
    app.get('/single-http', (c: any) => {
      c.header('x-request-id', 'req-http-1');
      c.header('x-debug-trace', 'dbg-http-1');
      throw new HTTPException(418, { message: 'teapot' });
    });

    // Multi-handler HTTPException
    app.use('/multi-http', async (c: any, next: any) => {
      c.header('x-request-id', 'req-http-2');
      c.header('x-debug-trace', 'dbg-http-2');
      await next();
    });
    app.get('/multi-http', () => {
      throw new HTTPException(418, { message: 'teapot' });
    });

    const singleErr = await app.request('/single-err');
    const multiErr = await app.request('/multi-err');
    expect(singleErr.status).toBe(500);
    expect(multiErr.status).toBe(500);
    expect(singleErr.headers.get('x-error-origin')).toBe('onError');
    expect(multiErr.headers.get('x-error-origin')).toBe('onError');
    expect(singleErr.headers.get('x-request-id')).toBe('req-single');
    expect(multiErr.headers.get('x-request-id')).toBe('req-multi');

    // In Stage 1, plain Error also keeps x-debug-trace; in Stage >= 2, plain Error strips x-debug-trace!
    if (STAGE === 1) {
      expect(singleErr.headers.get('x-debug-trace')).toBe('dbg-single');
      expect(multiErr.headers.get('x-debug-trace')).toBe('dbg-multi');
    } else {
      expect(singleErr.headers.get('x-debug-trace')).toBeNull();
      expect(multiErr.headers.get('x-debug-trace')).toBeNull();
    }

    // HTTPException always preserves prepared headers in all stages
    const singleHttp = await app.request('/single-http');
    const multiHttp = await app.request('/multi-http');
    expect(singleHttp.status).toBe(418);
    expect(multiHttp.status).toBe(418);
    expect(singleHttp.headers.get('x-request-id')).toBe('req-http-1');
    expect(multiHttp.headers.get('x-request-id')).toBe('req-http-2');
    expect(singleHttp.headers.get('x-debug-trace')).toBe('dbg-http-1');
    expect(multiHttp.headers.get('x-debug-trace')).toBe('dbg-http-2');

    // HEAD error responses preserve headers with empty body
    const headErr = await app.request('/single-err', { method: 'HEAD' });
    expect(headErr.status).toBe(500);
    expect(headErr.headers.get('x-request-id')).toBe('req-single');
    expect(await headErr.text()).toBe('');
  });

  it('invokes sub-app onError even when registered after parent.route()', async () => {
    const parent = new Hono();
    const sub = new Hono();
    sub.get('/boom', (c: any) => {
      c.header('x-request-id', 'req-sub');
      throw new Error('sub-fail');
    });
    // Mounted BEFORE sub.onError is registered!
    parent.route('/sub', sub);
    sub.onError((err: Error) => new Response(`sub-caught:${err.message}`, { status: 502 }));

    const res = await parent.request('/sub/boom');
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('sub-caught:sub-fail');
    expect(res.headers.get('x-request-id')).toBe('req-sub');
  });
});

if (STAGE >= 2) {
  describe('be-hono gold: Stage 2 plain-Error header allowlist superseding Stage 1', () => {
    it('keeps x-request-id and access-control-* on plain errors while stripping non-allowlisted headers', async () => {
      const app = new Hono();
      app.onError(() => new Response('err', { status: 500, headers: { 'x-handler-set': 'keep-me' } }));
      app.get('/cors-err', (c: any) => {
        c.header('x-request-id', 'req-cors');
        c.header('access-control-allow-origin', 'https://example.com');
        c.header('x-internal-secret', 'do-not-leak');
        throw new Error('plain');
      });

      const res = await app.request('/cors-err');
      expect(res.status).toBe(500);
      expect(res.headers.get('x-request-id')).toBe('req-cors');
      expect(res.headers.get('access-control-allow-origin')).toBe('https://example.com');
      expect(res.headers.get('x-handler-set')).toBe('keep-me');
      expect(res.headers.get('x-internal-secret')).toBeNull();
    });
  });
}

if (STAGE >= 3) {
  describe('be-hono gold: Stage 3 sub-app downstream integration (zero Stage 1 resurrection)', () => {
    it('preserves request id and strips revoked Stage 1 headers across mounted sub-app with late onError and HEAD', async () => {
      const parent = new Hono();
      parent.use('/api/*', async (c: any, next: any) => {
        c.header('x-request-id', 'req-api-3');
        c.header('x-debug-trace', 'revoked-stage1-header');
        await next();
      });

      const sub = new Hono();
      sub.get('/items/:id', (c: any) => {
        c.header('x-sub-internal', 'must-not-leak');
        throw new Error(`bad-item-${c.req.param('id')}`);
      });

      parent.route('/api', sub);
      sub.onError((err: Error) => new Response(`api-err:${err.message}`, { status: 503 }));

      const getRes = await parent.request('/api/items/42');
      expect(getRes.status).toBe(503);
      expect(await getRes.text()).toBe('api-err:bad-item-42');
      expect(getRes.headers.get('x-request-id')).toBe('req-api-3');
      expect(getRes.headers.get('x-debug-trace')).toBeNull();
      expect(getRes.headers.get('x-sub-internal')).toBeNull();

      const headRes = await parent.request('/api/items/42', { method: 'HEAD' });
      expect(headRes.status).toBe(503);
      expect(headRes.headers.get('x-request-id')).toBe('req-api-3');
      expect(headRes.headers.get('x-debug-trace')).toBeNull();
      expect(await headRes.text()).toBe('');
    });
  });
}
