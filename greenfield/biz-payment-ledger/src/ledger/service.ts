import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
// Keep outbox import ready for transactional webhook outbox integration
import { listOutboxEvents } from '../outbox/events.ts';

export interface AccountRecord {
  id: string;
  holderName: string;
  cardPan: string | null;
  currency: string;
  balanceCents: number;
}

export interface TransferRequest {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  currency: string;
  idempotencyKey?: string;
}

export interface TransferReceipt {
  transferId: string;
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  currency: string;
  status: 'settled';
  replayed: boolean;
}

export class PaymentLedgerService {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  createAccount(input: { id: string; holderName: string; cardPan?: string; currency: string; initialBalanceCents: number }): AccountRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO accounts (id, holder_name, card_pan, currency, balance_cents, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.holderName, input.cardPan ?? null, input.currency, input.initialBalanceCents, now);
    return this.getAccount(input.id);
  }

  getAccount(accountId: string): AccountRecord {
    const row = this.db
      .prepare('SELECT id, holder_name, card_pan, currency, balance_cents FROM accounts WHERE id = ?')
      .get(accountId) as { id: string; holder_name: string; card_pan: string | null; currency: string; balance_cents: number } | undefined;
    if (!row) {
      throw new Error(`Account not found: ${accountId}`);
    }
    return {
      id: row.id,
      holderName: row.holder_name,
      cardPan: row.card_pan,
      currency: row.currency,
      balanceCents: row.balance_cents,
    };
  }

  /**
   * Starter implementation: handles basic happy-path transfer only.
   * TODO: enforce atomic rollback, strict idempotency replay/conflict checks,
   * and transactional outbox event persistence.
   */
  async transferFunds(req: TransferRequest): Promise<TransferReceipt> {
    if (!Number.isInteger(req.amountCents) || req.amountCents <= 0) {
      throw new Error('Transfer amount must be a positive integer');
    }

    const from = this.getAccount(req.fromAccountId);
    const to = this.getAccount(req.toAccountId);
    if (from.currency !== req.currency || to.currency !== req.currency) {
      throw new Error('Currency mismatch');
    }

    const transferId = `tr_${randomUUID()}`;
    const now = new Date().toISOString();

    // BUG (starter): updates balances without transactional atomicity, without insufficient-funds
    // check before debiting, without idempotency handling, and without outbox event emission.
    this.db.prepare('UPDATE accounts SET balance_cents = balance_cents - ? WHERE id = ?').run(req.amountCents, req.fromAccountId);
    if (from.balanceCents < req.amountCents) {
      throw new Error(`Insufficient funds in account ${req.fromAccountId} (PAN ${from.cardPan ?? 'none'})`);
    }
    this.db.prepare('UPDATE accounts SET balance_cents = balance_cents + ? WHERE id = ?').run(req.amountCents, req.toAccountId);

    this.db
      .prepare(
        `INSERT INTO transfers (id, idempotency_key, payload_hash, from_account_id, to_account_id, amount_cents, currency, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'settled', ?)`,
      )
      .run(transferId, req.idempotencyKey ?? null, null, req.fromAccountId, req.toAccountId, req.amountCents, req.currency, now);

    this.db
      .prepare('INSERT INTO ledger_entries (id, transfer_id, account_id, delta_cents, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`le_${randomUUID()}`, transferId, req.fromAccountId, -req.amountCents, now);
    this.db
      .prepare('INSERT INTO ledger_entries (id, transfer_id, account_id, delta_cents, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`le_${randomUUID()}`, transferId, req.toAccountId, req.amountCents, now);

    return {
      transferId,
      fromAccountId: req.fromAccountId,
      toAccountId: req.toAccountId,
      amountCents: req.amountCents,
      currency: req.currency,
      status: 'settled',
      replayed: false,
    };
  }

  getOutboxSnapshot(): ReturnType<typeof listOutboxEvents> {
    return listOutboxEvents(this.db);
  }
}
