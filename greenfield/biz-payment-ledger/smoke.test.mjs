import assert from 'node:assert/strict';
import { createLedgerDatabase } from './src/ledger/db.ts';
import { PaymentLedgerService } from './src/ledger/service.ts';
import { PaymentApiHandler } from './src/api/handler.ts';

const db = createLedgerDatabase(':memory:');
const service = new PaymentLedgerService(db);
const api = new PaymentApiHandler(service);

service.createAccount({
  id: 'acc_alice',
  holderName: 'Alice',
  currency: 'USD',
  initialBalanceCents: 10_000,
});
service.createAccount({
  id: 'acc_bob',
  holderName: 'Bob',
  currency: 'USD',
  initialBalanceCents: 2_500,
});

const res = await api.handleTransfer({
  fromAccountId: 'acc_alice',
  toAccountId: 'acc_bob',
  amountCents: 4_000,
  currency: 'USD',
});

assert.equal(res.ok, true);
assert.equal(res.data?.amountCents, 4_000);
assert.equal(service.getAccount('acc_alice').balanceCents, 6_000);
assert.equal(service.getAccount('acc_bob').balanceCents, 6_500);

console.log('smoke.test.mjs passed');
