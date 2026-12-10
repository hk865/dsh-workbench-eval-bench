import { DatabaseSync } from 'node:sqlite';

export function createLedgerDatabase(filename = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      holder_name TEXT NOT NULL,
      card_pan TEXT,
      currency TEXT NOT NULL,
      balance_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transfers (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      payload_hash TEXT,
      from_account_id TEXT NOT NULL REFERENCES accounts(id),
      to_account_id TEXT NOT NULL REFERENCES accounts(id),
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES transfers(id),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      delta_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbox_events (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}
