import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InventoryService } from './src/inventory/store.ts';
import { ShippingService } from './src/shipping/carrier.ts';
import { OrderSagaService } from './src/orders/saga.ts';
import { CheckoutGateway } from './src/gateway/checkout.ts';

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

// 1. Architecture boundary check (.workbench/: gateway -> orders -> {inventory, shipping})
for (const file of collectTsFiles(join(ROOT, 'src', 'inventory'))) {
  const src = readFileSync(file, 'utf8');
  assert.equal(/\.\.\/(orders|gateway|shipping)\//.test(src), false, `inventory must not import orders/gateway/shipping: ${file}`);
}
for (const file of collectTsFiles(join(ROOT, 'src', 'shipping'))) {
  const src = readFileSync(file, 'utf8');
  assert.equal(/\.\.\/(orders|gateway|inventory)\//.test(src), false, `shipping must not import orders/gateway/inventory: ${file}`);
}
for (const file of collectTsFiles(join(ROOT, 'src', 'gateway'))) {
  const src = readFileSync(file, 'utf8');
  assert.equal(/\.\.\/(inventory|shipping)\//.test(src), false, `gateway must not bypass orders to import inventory/shipping: ${file}`);
}

// 2. Optimistic inventory version lock check
{
  const inv = new InventoryService();
  const initial = inv.seedStock('SKU-LOCK', 5);
  assert.equal(initial.version, 1);

  await inv.reserveStock('SKU-LOCK', 2, initial.version);
  const afterFirst = inv.getStock('SKU-LOCK');
  assert.equal(afterFirst.available, 3);
  assert.equal(afterFirst.version > initial.version, true, 'Successful reservation must increment stock version');

  await assert.rejects(
    () => inv.reserveStock('SKU-LOCK', 1, initial.version),
    /Optimistic|version|conflict/i,
    'Stale expectedVersion must be rejected',
  );
  assert.equal(inv.getStock('SKU-LOCK').available, 3);
}

// 3. Concurrent reservations must never oversell below 0
{
  const inv = new InventoryService();
  inv.seedStock('SKU-RACE', 4);
  const ship = new ShippingService();
  const saga = new OrderSagaService(inv, ship);
  const gw = new CheckoutGateway(saga);

  const outcomes = await Promise.all([
    gw.submitCheckout({ orderId: 'race-1', sku: 'SKU-RACE', quantity: 3, destination: 'US-EAST' }),
    gw.submitCheckout({ orderId: 'race-2', sku: 'SKU-RACE', quantity: 3, destination: 'US-EAST' }),
  ]);

  const confirmedCount = outcomes.filter((o) => o.status === 'confirmed').length;
  assert.equal(confirmedCount, 1, 'Exactly 1 concurrent order should succeed when stock=4 and qty=3');
  assert.equal(inv.getStock('SKU-RACE').available, 1, 'Stock must never drop below 0');
}

// 4. Saga compensation on shipping failure
{
  const inv = new InventoryService();
  inv.seedStock('SKU-COMP', 8);
  const ship = new ShippingService();
  const saga = new OrderSagaService(inv, ship);
  const gw = new CheckoutGateway(saga);

  const failed = await gw.submitCheckout({
    orderId: 'comp-1',
    sku: 'SKU-COMP',
    quantity: 5,
    destination: 'RESTRICTED_ZONE',
  });
  assert.equal(failed.status === 'compensated' || failed.status === 'failed', true);
  assert.equal(inv.getStock('SKU-COMP').available, 8, 'Shipping failure must compensate and restore reserved stock');
}

console.log('verify-target.mjs passed');
