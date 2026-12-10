import { OrderSagaService, type OrderResult, type PlaceOrderInput } from '../orders/saga.ts';

export class CheckoutGateway {
  readonly orders: OrderSagaService;

  constructor(orders: OrderSagaService) {
    this.orders = orders;
  }

  async submitCheckout(input: PlaceOrderInput): Promise<OrderResult> {
    return this.orders.placeOrder(input);
  }
}
