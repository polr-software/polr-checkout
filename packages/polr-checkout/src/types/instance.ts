import type {
  CancelOrderInput,
  CancelOrderResult,
  CreateOrderInput,
  CreateOrderResult,
  GetOrderResult,
  ListOrdersInput,
  ListOrdersResult,
  ResolveShippingInput,
  ResolveShippingResult,
  SyncOrderInput,
  SyncOrderResult,
} from "../order/order.service";
import type {
  GetRefundResult,
  ListRefundsInput,
  ListRefundsResult,
  RefundOrderInput,
  RefundOrderResult,
  SyncRefundInput,
} from "../refund/refund.service";
import type { PolrOptions } from "./options";

export interface PolrInstance<TOptions extends PolrOptions = PolrOptions> {
  options: TOptions;
  handler: (request: Request) => Promise<Response>;

  createOrder: (input: CreateOrderInput) => Promise<CreateOrderResult>;
  getOrder: (id: string) => Promise<GetOrderResult | null>;
  listOrders: (input?: ListOrdersInput) => Promise<ListOrdersResult>;
  /** Reconciles provider results even after expiry or cancellation. May verify payments and run hooks. */
  syncOrder: (input: SyncOrderInput) => Promise<SyncOrderResult | null>;
  cancelOrder: (input: CancelOrderInput) => Promise<CancelOrderResult>;
  resolveShipping: (input: ResolveShippingInput) => Promise<ResolveShippingResult | null>;

  /** Initiates a refund (full or partial) for a paid order. */
  refundOrder: (input: RefundOrderInput) => Promise<RefundOrderResult>;
  getRefund: (id: string) => Promise<GetRefundResult | null>;
  listRefunds: (input?: ListRefundsInput) => Promise<ListRefundsResult>;
  /** Reconciles a pending refund with the payment provider. */
  syncRefund: (input: SyncRefundInput) => Promise<GetRefundResult | null>;
}
