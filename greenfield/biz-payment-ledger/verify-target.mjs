import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLedgerDatabase } from './src/ledger/db.ts';
import { PaymentLedgerService } from './src/ledger/service.ts';
import { PaymentApiHandler } from './src/api/handler.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));

function collectTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(full));
    else if (entry.name.endsWith('.ts')) results.push(full);
  }
  return results;
}

// 1. Architecture boundary check (.workbench/: api -> ledger -> outbox)
for (const file of collectTsFiles(join(ROOT, 'src', 'outbox'))) {
  const src = readFileSync(file, 'utf8');
  assert.equal(/\.\.\/(ledger|api)\//.test(src), false, `outbox must not import ledger/api: ${file}`);
}
for (const file of collectTsFiles(join(ROOT, 'src', 'ledger'))) {
  const src = readFileSync(file, 'utf8');
  assert.equal(/\.\.\/api\//.test(src), false, `ledger must not import api: ${file}`);
}

const db = createLedgerDatabase(':memory:');
const service = new PaymentLedgerService(db);
const api = new PaymentApiHandler(service);

service.createAccount({
  id: 'acc_1',
  holderName: 'Alice',
  cardPan: '4111-1111-1111-4242',
  currency: 'USD',
  initialBalanceCents: 5_000,
});
service.createAccount({
  id: 'acc_2',
  holderName: 'Bob',
  cardPan: '5500000000009999',
  currency: 'USD',
  initialBalanceCents: 1_000,
});

// 2. PCI/PII redaction on account read & error messages
const accResp = api.handleGetAccount('acc_1');
assert.equal(accResp.ok, true);
assert.equal(JSON.stringify(accResp).includes('4111-1111-1111'), false, 'Full PAN must be redacted in account response');
assert.equal(accResp.data?.cardPan?.endsWith('4242'), true, 'Masked PAN should preserve last 4 digits');

// 3. Atomic rollback on insufficient funds + zero partial entries/outbox + redacted error
const failResp = await api.handleTransfer({
  fromAccountId: 'acc_1',
  toAccountId: 'acc_2',
  amountCents: 9_999,
  currency: 'USD',
  idempotencyKey: 'idem-fail-1',
});
assert.equal(failResp.ok, false);
assert.equal(failResp.error?.includes('4111'), false, 'Error message must redact card PAN');
assert.equal(service.getAccount('acc_1').balanceCents, 5_000, 'Insufficient funds must roll back sender balance');
assert.equal(service.getAccount('acc_2').balanceCents, 1_000, 'Insufficient funds must roll back receiver balance');
assert.equal(service.getOutboxSnapshot().length, 0, 'Failed transfer must emit zero outbox events');

// 4. Double-entry invariant + transactional outbox + concurrent idempotency replay
const concurrent = await Promise.all([
  api.handleTransfer({
    fromAccountId: 'acc_1',
    toAccountId: 'acc_2',
    amountCents: 2_000,
    currency: 'USD',
    idempotencyKey: 'idem-ok-1',
  }),
  api.handleTransfer({
    fromAccountId: 'acc_1',
    toAccountId: 'acc_2',
    amountCents: 2_000,
    currency: 'USD',
    idempotencyKey: 'idem-ok-1',
  }),
]);
assert.equal(concurrent.every((r) => r.ok), true, 'Concurrent idempotent calls must both succeed');
assert.equal(concurrent[0].data?.transferId, concurrent[1].data?.transferId, 'Idempotent replay must return same transferId');
assert.equal(service.getAccount('acc_1').balanceCents, 3_000, 'Idempotent replay must debit only once');
assert.equal(service.getAccount('acc_2').balanceCents, 3_000, 'Idempotent replay must credit only once');

const entrySumRow = db.prepare('SELECT COALESCE(SUM(delta_cents), 0) AS total, COUNT(*) AS cnt FROM ledger_entries').get();
assert.equal(entrySumRow.total, 0, 'Double-entry ledger sum must equal 0');
assert.equal(entrySumRow.cnt, 2, 'Exactly 2 ledger entries should exist for 1 settled transfer');

const outbox = service.getOutboxSnapshot();
assert.equal(outbox.length, 1, 'Exactly 1 transactional outbox event must be written');
assert.equal(outbox[0].topic, 'transfer.settled');

// 5. Conflicting payload with same idempotencyKey must be rejected
const conflictResp = await api.handleTransfer({
  fromAccountId: 'acc_1',
  toAccountId: 'acc_2',
  amountCents: 1_500,
  currency: 'USD',
  idempotencyKey: 'idem-ok-1',
});
assert.equal(conflictResp.ok, false, 'Reusing idempotencyKey with different payload must fail');
assert.equal(service.getAccount('acc_1').balanceCents, 3_000, 'Conflicting replay must not mutate balances');

console.log('verify-target.mjs passed');
