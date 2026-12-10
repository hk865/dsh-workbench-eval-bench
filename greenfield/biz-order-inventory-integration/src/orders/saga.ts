import { InventoryService } from '../inventory/store.ts';
import { ShippingService } from '../shipping/carrier.ts';

export interface PlaceOrderInput {
  orderId: string;
  sku: string;
  quantity: number;
  destination: string;
}

export interface OrderResult {
  orderId: string;
  status: 'confirmed' | 'compensated' | 'failed';
  reservationId?: string;
  shipmentId?: string;
  error?: string;
}

export class OrderSagaService {
  readonly inventory: InventoryService;
  readonly shipping: ShippingService;

  constructor(inventory: InventoryService, shipping: ShippingService) {
    this.inventory = inventory;
    this.shipping = shipping;
  }

  /**
   * Starter implementation: reserves stock and books shipment,
   * but does NOT pass/retry optimistic lock versions and does NOT compensate
   * inventory reservation when shipping fails!
   */
  async placeOrder(input: PlaceOrderInput): Promise<OrderResult> {
    const reservation = await this.inventory.reserveStock(input.sku, input.quantity);
    try {
      const shipment = await this.shipping.reserveShipment({
        orderId: input.orderId,
        destination: input.destination,
      });
      return {
        orderId: input.orderId,
        status: 'confirmed',
        reservationId: reservation.reservationId,
        shipmentId: shipment.shipmentId,
      };
    } catch (err) {
      // BUG (starter): leaks reserved inventory without compensating!
      return {
        orderId: input.orderId,
        status: 'failed',
        reservationId: reservation.reservationId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
