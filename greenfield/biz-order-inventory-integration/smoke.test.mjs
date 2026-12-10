import assert from 'node:assert/strict';
import { InventoryService } from './src/inventory/store.ts';
import { ShippingService } from './src/shipping/carrier.ts';
import { OrderSagaService } from './src/orders/saga.ts';
import { CheckoutGateway } from './src/gateway/checkout.ts';

const inventory = new InventoryService();
inventory.seedStock('SKU-A', 10);
const shipping = new ShippingService();
const orders = new OrderSagaService(inventory, shipping);
const gateway = new CheckoutGateway(orders);

const result = await gateway.submitCheckout({
  orderId: 'ord-1',
  sku: 'SKU-A',
  quantity: 3,
  destination: 'US-WEST',
});

assert.equal(result.status, 'confirmed');
assert.equal(inventory.getStock('SKU-A').available, 7);

console.log('smoke.test.mjs passed');
