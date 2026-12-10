# Order-Inventory-Shipping Integration (`biz-order-inventory-integration`)

Multi-module TypeScript integration starter (`gateway -> orders -> inventory | shipping`) with `.workbench/` module boundaries.

## Baseline vs Target
- `node smoke.test.mjs` passes on the starter code (happy-path single order placement).
- `node verify-target.mjs` currently **fails** and requires implementing:
  1. **Saga Compensation**: If `shipping.reserveShipment` fails after inventory was reserved, `orders` must compensate by releasing the inventory reservation and marking the order `'failed'` / `'compensated'`.
  2. **Optimistic Inventory Version Lock**: `InventoryService` must track a monotonic `version` per SKU and reject/retry stale optimistic updates so concurrent reservations never oversell below `0`.
  3. **Module Boundaries**: Preserve `.workbench/` rules (`gateway -> orders -> {inventory, shipping}`; `inventory` and `shipping` must have zero reverse imports; `gateway` must not import `inventory`/`shipping` directly).
