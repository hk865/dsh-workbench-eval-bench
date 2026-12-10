import type { DatabaseSync } from 'node:sqlite';

export interface OutboxEventInput {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}

export interface OutboxEventRow {
  id: string;
  topic: string;
  payloadJson: string;
  status: string;
  createdAt: string;
}

/**
 * Record an outbox event into `outbox_events`.
 * Callers must execute this inside the same SQLite transaction as the ledger mutation.
 */
export function appendOutboxEvent(db: DatabaseSync, input: OutboxEventInput): void {
  db.prepare(
    `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
  ).run(input.id, input.topic, JSON.stringify(input.payload), new Date().toISOString());
}

export function listOutboxEvents(db: DatabaseSync): OutboxEventRow[] {
  const rows = db
    .prepare('SELECT id, topic, payload_json, status, created_at FROM outbox_events ORDER BY created_at ASC, id ASC')
    .all() as Array<{ id: string; topic: string; payload_json: string; status: string; created_at: string }>;
  return rows.map((row) => ({
    id: row.id,
    topic: row.topic,
    payloadJson: row.payload_json,
    status: row.status,
    createdAt: row.created_at,
  }));
}
