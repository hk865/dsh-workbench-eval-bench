export interface SkuStock {
  sku: string;
  available: number;
  version: number;
}

export interface Reservation {
  reservationId: string;
  sku: string;
  quantity: number;
  released: boolean;
}

export class OptimisticLockError extends Error {
  constructor(sku: string, expectedVersion: number, actualVersion: number) {
    super(`Optimistic lock conflict for ${sku}: expected version ${expectedVersion}, got ${actualVersion}`);
    this.name = 'OptimisticLockError';
  }
}

export class InventoryService {
  private readonly stock = new Map<string, SkuStock>();
  private readonly reservations = new Map<string, Reservation>();
  private seq = 0;

  seedStock(sku: string, available: number): SkuStock {
    const entry: SkuStock = { sku, available, version: 1 };
    this.stock.set(sku, entry);
    return { ...entry };
  }

  getStock(sku: string): SkuStock {
    const entry = this.stock.get(sku);
    if (!entry) throw new Error(`Unknown SKU: ${sku}`);
    return { ...entry };
  }

  /**
   * Starter implementation (incomplete):
   * - Ignores `expectedVersion` optimistic lock checks and does not bump `version`
   * - Allows concurrent async callers to oversell below 0 if awaiting between read & write
   */
  async reserveStock(sku: string, quantity: number, expectedVersion?: number): Promise<Reservation> {
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error('Reservation quantity must be a positive integer');
    }
    const current = this.stock.get(sku);
    if (!current) throw new Error(`Unknown SKU: ${sku}`);

    // Simulate async I/O latency
    const snapshotAvailable = current.available;
    await Promise.resolve();

    void expectedVersion;
    if (snapshotAvailable < quantity) {
      throw new Error(`Insufficient stock for ${sku}`);
    }

    current.available = snapshotAvailable - quantity;
    this.seq += 1;
    const reservation: Reservation = {
      reservationId: `res_${this.seq}`,
      sku,
      quantity,
      released: false,
    };
    this.reservations.set(reservation.reservationId, reservation);
    return { ...reservation };
  }

  async releaseReservation(reservationId: string): Promise<void> {
    const res = this.reservations.get(reservationId);
    if (!res || res.released) return;
    const current = this.stock.get(res.sku);
    if (current) {
      current.available += res.quantity;
      current.version += 1;
    }
    res.released = true;
  }
}
