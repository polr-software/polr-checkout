import type { PgDatabase } from "drizzle-orm/pg-core";

import type * as schema from "./schema";
import type {
  NewStoredOrder,
  NewStoredRefund,
  OrderStatus,
  RefundStatus,
  StoredOrder,
  StoredRefund,
} from "../types/models";

export type PolrDatabase = PgDatabase<any, typeof schema>;

export interface PolrDatabaseAdapter {
  store: PolrStore;
}

export interface ListStoredOrdersInput {
  providerId: string;
  /** Instant used to filter effective order status before applying the page limit. */
  asOf?: Date;
  status?: OrderStatus;
  limit?: number;
  before?: { createdAt: Date; id: string };
}

export interface ListStoredOrdersResult {
  orders: StoredOrder[];
  hasMore: boolean;
}

export interface ListStoredRefundsInput {
  providerId: string;
  orderId?: string;
  status?: RefundStatus;
  limit?: number;
  before?: { createdAt: Date; id: string };
}

export interface ListStoredRefundsResult {
  refunds: StoredRefund[];
  hasMore: boolean;
}

export interface SetRefundStatusInput {
  id: string;
  status: "completed" | "rejected";
  notify?: boolean;
  providerData?: Record<string, unknown>;
}

export interface SetRefundStatusResult {
  refund: StoredRefund;
  order: StoredOrder;
}

export interface BeginWebhookEventInput {
  payload: Record<string, unknown>;
  providerEventId: string;
  providerId: string;
  traceId: string;
  type: string;
}

export interface FinishWebhookEventInput {
  traceId: string;
  error?: string;
  providerEventId: string;
  providerId: string;
  status: "failed" | "processed";
}

export interface PolrStore {
  /** Permanently binds a provider alias to its non-secret operator account identity. */
  bindProviderAccount(providerId: string, accountId: string): Promise<void>;
  getOrderByKey(providerId: string, key: string): Promise<StoredOrder | null>;
  /** Atomically claims a pending attempt. An order must still be within its local payment window. */
  claimDispatch(kind: "order" | "refund", id: string, expected: string): Promise<string | null>;
  finishRegistration(
    id: string,
    attempt: string,
    data: Record<string, unknown>,
    transactionId?: string | null,
  ): Promise<void>;
  finishRefundDispatch(id: string, attempt: string): Promise<void>;
  acknowledgeHook(id: string, hook: "paid" | "refunded", refundId?: string): Promise<void>;
  createOrder(row: NewStoredOrder): Promise<StoredOrder>;
  getOrder(id: string): Promise<StoredOrder | null>;
  listOrders(input: ListStoredOrdersInput): Promise<ListStoredOrdersResult>;
  /** Cancels only an order that is still effectively pending at the write. */
  setOrderCancelled(input: { id: string; reason?: string }): Promise<StoredOrder | null>;
  setOrderFailed(input: {
    attempt?: string;
    returned?: boolean;
    id: string;
    error: string;
    providerData?: Record<string, unknown>;
    providerTransactionId?: string | null;
  }): Promise<StoredOrder | null>;
  setOrderPaid(input: {
    notify?: boolean;
    id: string;
    providerData?: Record<string, unknown>;
    providerTransactionId: string;
  }): Promise<StoredOrder | null>;
  getRefundByKey(providerId: string, key: string): Promise<StoredRefund | null>;
  reserveRefund(
    row: Pick<StoredRefund, "id" | "orderId" | "providerId" | "reason"> & {
      idempotencyKey: string;
      statusUrl: string;
    },
    requested: number | "remaining",
  ): Promise<StoredRefund | null>;
  createRefund(row: NewStoredRefund): Promise<StoredRefund>;
  getRefund(id: string): Promise<StoredRefund | null>;
  listRefunds(input: ListStoredRefundsInput): Promise<ListStoredRefundsResult>;
  /**
   * Transitions a pending refund to `completed`/`rejected`. On `completed`,
   * increments the order's `refundedAmount` and recomputes its status. Returns
   * `null` when the refund was not pending (idempotent no-op).
   */
  setRefundStatus(input: SetRefundStatusInput): Promise<SetRefundStatusResult | null>;
  beginWebhookEvent(input: BeginWebhookEventInput): Promise<"claimed" | "busy" | "processed">;
  finishWebhookEvent(input: FinishWebhookEventInput): Promise<boolean>;
}
