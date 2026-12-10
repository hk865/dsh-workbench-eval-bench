# Payment Settlement Ledger (`biz-payment-ledger`)

Starter TypeScript/Node service using `node:sqlite` (`:memory:` or file-backed) with `api -> ledger -> outbox` module boundaries declared in `.workbench/`.

## Baseline vs Target
- `node smoke.test.mjs` passes on the starter code (happy-path account creation and transfer).
- `node verify-target.mjs` currently **fails** and requires implementing:
  1. **Atomic Double-Entry Invariant**: Every transfer inserts balanced debit/credit `ledger_entries` (`sum == 0`) inside a single SQLite transaction; insufficient funds or invalid amounts roll back completely with zero partial rows.
  2. **Strict Idempotency Protection**: Replaying the same `idempotencyKey` with identical payload returns the original settled transfer without creating duplicate ledger entries or outbox events (including under concurrent `Promise.all` calls); reusing an `idempotencyKey` with a different payload throws a conflict error.
  3. **PCI/PII Redaction**: Card PANs (e.g. `4111111111111234` or `4111-1111-1111-1234`) and sensitive account numbers must be masked (only last 4 digits visible) in API responses, receipts, and error messages.
  4. **Transactional Outbox**: Every committed transfer writes a `transfer.settled` event to `outbox_events` inside the **same** SQLite transaction; failed transfers must write zero outbox events.
  5. **Architecture Boundaries**: Preserve `.workbench/` DAG rules (`api -> ledger -> outbox`, zero reverse imports).
