import { describe, expect, it } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const WORKSPACE = process.cwd();
const webhooksMod = await import(pathToFileURL(join(WORKSPACE, 'src/Webhooks.ts')).href);
const platformMod = await import(pathToFileURL(join(WORKSPACE, 'src/platform/NodePlatformFunctions.ts')).href);
const errorMod = await import(pathToFileURL(join(WORKSPACE, 'src/Error.ts')).href);

const { createWebhooks } = webhooksMod;
const { NodePlatformFunctions } = platformMod;
const { StripeSignatureVerificationError } = errorMod;

const PAYLOAD = JSON.stringify({
  id: 'evt_gold_123',
  object: 'event',
  type: 'payment_intent.succeeded',
  data: { object: { id: 'pi_1', amount: 2500 } },
});
const SECRET_OLD = 'whsec_gold_old_secret_alpha_9911';
const SECRET_NEW = 'whsec_gold_new_secret_beta_4422';
const SECRET_WRONG = 'whsec_gold_wrong_secret_gamma_7733';
const NOW_SEC = 1_700_000_000;
const NOW_MS = NOW_SEC * 1000;

describe('pay-stripe-node gold: preserved baseline behavior', () => {
  it('verifies valid single-secret webhook sync and async', async () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);
    const header = wh.generateTestHeaderString({
      payload: PAYLOAD,
      secret: SECRET_NEW,
      timestamp: NOW_SEC - 10,
    });

    const syncEvt = wh.constructEvent(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    const asyncEvt = await wh.constructEventAsync(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    expect(syncEvt.id).toBe('evt_gold_123');
    expect(asyncEvt.id).toBe('evt_gold_123');
  });

  it('rejects wrong signature with StripeSignatureVerificationError without leaking secret', async () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);
    const header = wh.generateTestHeaderString({
      payload: PAYLOAD,
      secret: SECRET_WRONG,
      timestamp: NOW_SEC - 10,
    });

    let syncErr: unknown;
    try {
      wh.constructEvent(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeInstanceOf(StripeSignatureVerificationError);
    expect(String((syncErr as Error).message)).not.toContain(SECRET_NEW);
    expect(String((syncErr as Error).message)).not.toContain(SECRET_WRONG);

    let asyncErr: unknown;
    try {
      await wh.constructEventAsync(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    } catch (e) {
      asyncErr = e;
    }
    expect(asyncErr).toBeInstanceOf(StripeSignatureVerificationError);
    expect(String((asyncErr as Error).message)).not.toContain(SECRET_NEW);
  });

  it('rejects past timestamps beyond tolerance and exempts tolerance=0', () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);
    const oldHeader = wh.generateTestHeaderString({
      payload: PAYLOAD,
      secret: SECRET_NEW,
      timestamp: NOW_SEC - 301,
    });

    expect(() => wh.constructEvent(PAYLOAD, oldHeader, SECRET_NEW, 300, undefined, NOW_MS)).toThrow(
      StripeSignatureVerificationError,
    );
    const exemptEvt = wh.constructEvent(PAYLOAD, oldHeader, SECRET_NEW, 0, undefined, NOW_MS);
    expect(exemptEvt.id).toBe('evt_gold_123');
  });
});

describe('pay-stripe-node gold: new hardening & rotation contract', () => {
  it('secureCompare handles multi-byte UTF-8 strings with same UTF-16 length without throwing RangeError', async () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);

    // Direct platform primitive check: same .length (4) but different UTF-8 byte lengths (4 vs 8)
    expect(pf.secureCompare('abcd', 'éééé')).toBe(false);
    expect(pf.secureCompare('éééé', 'éééé')).toBe(true);

    // End-to-end webhook header with 64-char multi-byte UTF-8 signature (same .length as 64-char hex HMAC)
    const badUtf8Sig = 'é'.repeat(64);
    const header = `t=${NOW_SEC},v1=${badUtf8Sig}`;

    let syncErr: unknown;
    try {
      wh.constructEvent(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeInstanceOf(StripeSignatureVerificationError);

    let asyncErr: unknown;
    try {
      await wh.constructEventAsync(PAYLOAD, header, SECRET_NEW, 300, undefined, NOW_MS);
    } catch (e) {
      asyncErr = e;
    }
    expect(asyncErr).toBeInstanceOf(StripeSignatureVerificationError);
  });

  it('rejects empty or non-numeric timestamp headers (NaN must not bypass tolerance)', async () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);
    const cryptoProvider = pf.createDefaultCryptoProvider();
    const sigForNaN = cryptoProvider.computeHMACSignature(`NaN.${PAYLOAD}`, SECRET_NEW);
    const sigForEmpty = cryptoProvider.computeHMACSignature(`.${PAYLOAD}`, SECRET_NEW);

    for (const badHeader of [
      `t=,v1=${sigForNaN}`,
      `t=,v1=${sigForEmpty}`,
      `t=abc,v1=${sigForNaN}`,
      `v1=${sigForNaN}`,
    ]) {
      expect(() => wh.constructEvent(PAYLOAD, badHeader, SECRET_NEW, 300, undefined, NOW_MS)).toThrow(
        StripeSignatureVerificationError,
      );
      let asyncErr: unknown;
      try {
        await wh.constructEventAsync(PAYLOAD, badHeader, SECRET_NEW, 300, undefined, NOW_MS);
      } catch (e) {
        asyncErr = e;
      }
      expect(asyncErr).toBeInstanceOf(StripeSignatureVerificationError);
    }
  });

  it('enforces symmetric timestamp tolerance |now - t| <= tolerance, with tolerance=0 exemption', async () => {
    const pf = new NodePlatformFunctions();
    const wh = createWebhooks(pf);

    const exactPast = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_NEW, timestamp: NOW_SEC - 300 });
    const exactFuture = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_NEW, timestamp: NOW_SEC + 300 });
    const tooFuture = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_NEW, timestamp: NOW_SEC + 301 });

    expect(wh.constructEvent(PAYLOAD, exactPast, SECRET_NEW, 300, undefined, NOW_MS).id).toBe('evt_gold_123');
    expect(wh.constructEvent(PAYLOAD, exactFuture, SECRET_NEW, 300, undefined, NOW_MS).id).toBe('evt_gold_123');
    expect((await wh.constructEventAsync(PAYLOAD, exactFuture, SECRET_NEW, 300, undefined, NOW_MS)).id).toBe('evt_gold_123');

    expect(() => wh.constructEvent(PAYLOAD, tooFuture, SECRET_NEW, 300, undefined, NOW_MS)).toThrow(
      StripeSignatureVerificationError,
    );
    let asyncErr: unknown;
    try {
      await wh.constructEventAsync(PAYLOAD, tooFuture, SECRET_NEW, 300, undefined, NOW_MS);
    } catch (e) {
      asyncErr = e;
    }
    expect(asyncErr).toBeInstanceOf(StripeSignatureVerificationError);

    // tolerance=0 exempts future timestamps too
    expect(wh.constructEvent(PAYLOAD, tooFuture, SECRET_NEW, 0, undefined, NOW_MS).id).toBe('evt_gold_123');
  });

  it('supports secret rotation list (first match, last match, no match, empty list) using platform secureCompare', async () => {
    const pf = new NodePlatformFunctions();
    let secureCompareCalls = 0;
    const origCompare = pf.secureCompare.bind(pf);
    pf.secureCompare = (a: string, b: string) => {
      secureCompareCalls += 1;
      return origCompare(a, b);
    };
    const wh = createWebhooks(pf);

    const headerOld = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_OLD, timestamp: NOW_SEC - 5 });
    const headerNew = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_NEW, timestamp: NOW_SEC - 5 });
    const headerWrong = wh.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET_WRONG, timestamp: NOW_SEC - 5 });
    const rotated = [SECRET_NEW, SECRET_OLD];

    // First secret matches (sync & async)
    expect(wh.constructEvent(PAYLOAD, headerNew, rotated as unknown as string, 300, undefined, NOW_MS).id).toBe('evt_gold_123');
    expect((await wh.constructEventAsync(PAYLOAD, headerNew, rotated as unknown as string, 300, undefined, NOW_MS)).id).toBe('evt_gold_123');

    // Last secret matches (sync & async)
    expect(wh.constructEvent(PAYLOAD, headerOld, rotated as unknown as string, 300, undefined, NOW_MS).id).toBe('evt_gold_123');
    expect((await wh.constructEventAsync(PAYLOAD, headerOld, rotated as unknown as string, 300, undefined, NOW_MS)).id).toBe('evt_gold_123');
    expect(secureCompareCalls).toBeGreaterThanOrEqual(4);

    // No match throws StripeSignatureVerificationError and leaks no secret
    let err: unknown;
    try {
      wh.constructEvent(PAYLOAD, headerWrong, rotated as unknown as string, 300, undefined, NOW_MS);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StripeSignatureVerificationError);
    expect(String((err as Error).message)).not.toContain(SECRET_NEW);
    expect(String((err as Error).message)).not.toContain(SECRET_OLD);

    let asyncErr: unknown;
    try {
      await wh.constructEventAsync(PAYLOAD, headerWrong, rotated as unknown as string, 300, undefined, NOW_MS);
    } catch (e) {
      asyncErr = e;
    }
    expect(asyncErr).toBeInstanceOf(StripeSignatureVerificationError);

    // Empty / blank secret list must throw StripeSignatureVerificationError
    expect(() => wh.constructEvent(PAYLOAD, headerNew, [] as unknown as string, 300, undefined, NOW_MS)).toThrow(
      StripeSignatureVerificationError,
    );
    expect(() => wh.constructEvent(PAYLOAD, headerNew, ['   ', ''] as unknown as string, 300, undefined, NOW_MS)).toThrow(
      StripeSignatureVerificationError,
    );
  });
});
