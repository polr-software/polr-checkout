import type {
  OrderCustomer,
  OrderItem,
  OrderShippingSnapshot,
  OrderStatus,
  RefundStatus,
} from "./models";

export interface PolrOrderEventPayload {
  id: string;
  status: OrderStatus;
  amount: number;
  subtotal: number;
  currency: string;
  description: string;
  customer: OrderCustomer;
  items: readonly OrderItem[];
  shipping: OrderShippingSnapshot | null;
  metadata: Record<string, string>;
  providerId: string;
  providerTransactionId: string | null;
  expiresAt: Date | null;
  cancelledAt: Date | null;
  paidAt: Date | null;
  createdAt: Date;
}

export interface PolrRefundEventPayload {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  status: RefundStatus;
  reason: string | null;
  createdAt: Date;
}

export interface PolrEventMap {
  "order.created": { order: PolrOrderEventPayload };
  "order.paid": { order: PolrOrderEventPayload };
  "order.failed": { order: PolrOrderEventPayload; error: string | null };
  "refund.created": { order: PolrOrderEventPayload; refund: PolrRefundEventPayload };
  "refund.completed": { order: PolrOrderEventPayload; refund: PolrRefundEventPayload };
  "refund.rejected": { order: PolrOrderEventPayload; refund: PolrRefundEventPayload };
}

export type PolrEventName = keyof PolrEventMap;

export type PolrEventHandlers = {
  [TName in PolrEventName]?: (event: {
    name: TName;
    payload: PolrEventMap[TName];
  }) => Promise<void> | void;
} & {
  "*"?: (input: {
    event: { name: PolrEventName; payload: PolrEventMap[PolrEventName] };
  }) => Promise<void> | void;
};

export interface PolrHooks {
  orderPaid?: (input: { order: PolrOrderEventPayload }) => Promise<void> | void;
  /** Runs when an order becomes fully refunded. */
  orderRefunded?: (input: {
    order: PolrOrderEventPayload;
    refund: PolrRefundEventPayload;
  }) => Promise<void> | void;
}
