export interface ShipmentRequest {
  orderId: string;
  destination: string;
}

export interface ShipmentBooking {
  shipmentId: string;
  orderId: string;
  destination: string;
}

export class ShippingService {
  private seq = 0;

  async reserveShipment(req: ShipmentRequest): Promise<ShipmentBooking> {
    await Promise.resolve();
    if (req.destination === 'RESTRICTED_ZONE' || req.destination.trim().length === 0) {
      throw new Error(`Shipping unavailable for destination: ${req.destination}`);
    }
    this.seq += 1;
    return {
      shipmentId: `ship_${this.seq}`,
      orderId: req.orderId,
      destination: req.destination,
    };
  }
}
