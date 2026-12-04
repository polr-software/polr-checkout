import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTableCreator,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import type {
  OrderCustomer,
  OrderItem,
  OrderShippingSnapshot,
  OrderStatus,
  RefundStatus,
} from "../types/models";

const pgTable = pgTableCreator((name) => `polr_${name}`);

const createdAt = timestamp("created_at")
  .notNull()
  .$defaultFn(() => new Date());
const updatedAt = timestamp("updated_at")
  .notNull()
  .$defaultFn(() => new Date())
  .$onUpdateFn(() => new Date());

export const providerAccount = pgTable("provider_account", {
  providerId: text("provider_id").primaryKey(),
  accountId: text("account_id").notNull().unique(),
});

export const order = pgTable(
  "order",
  {
    id: text("id").primaryKey(),
    status: text("status").$type<OrderStatus>().notNull().default("pending"),

    amount: integer("amount").notNull(),
    subtotal: integer("subtotal").notNull(),
    idempotencyKey: text("idempotency_key"),
    requestHash: text("request_hash"),
    dispatch: text("dispatch"),
    providerOptions: jsonb("provider_options").$type<Record<string, unknown>>(),
    statusUrl: text("status_url"),
    cancelledAt: timestamp("cancelled_at"),
    cancelReason: text("cancel_reason"),
    paidHookPending: boolean("paid_hook_pending").notNull().default(false),
    refundHookId: text("refund_hook_id"),
    providerReturnedAt: timestamp("provider_returned_at"),
    refundedAmount: integer("refunded_amount").notNull().default(0),
    currency: text("currency").notNull(),
    description: text("description").notNull(),

    items: jsonb("items").$type<readonly OrderItem[]>().notNull().default([]),

    shipping: jsonb("shipping").$type<OrderShippingSnapshot | null>(),

    customer: jsonb("customer").$type<OrderCustomer>().notNull(),

    providerId: text("provider_id").notNull(),
    providerTransactionId: text("provider_transaction_id"),
    providerData: jsonb("provider_data").$type<Record<string, unknown>>().notNull().default({}),

    metadata: jsonb("metadata").$type<Record<string, string>>().notNull().default({}),
    returnUrl: text("return_url"),

    error: text("error"),
    paidAt: timestamp("paid_at"),
    expiresAt: timestamp("expires_at"),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex("polr_order_request_idx").on(table.providerId, table.idempotencyKey),
    check(
      "polr_order_amounts",
      sql`${table.amount} > 0 and ${table.subtotal} > 0 and ${table.refundedAmount} between 0 and ${table.amount}`,
    ),
    check(
      "polr_order_status",
      sql`${table.status} in ('pending','paid','failed','returned','cancelled','expired','partially_refunded','refunded')`,
    ),
    index("polr_order_page_idx").on(table.providerId, table.createdAt, table.id),
    index("polr_order_status_created_idx").on(table.status, table.createdAt),
    uniqueIndex("polr_order_provider_idx").on(table.providerId, table.providerTransactionId),
  ],
);

export const refund = pgTable(
  "refund",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => order.id),
    idempotencyKey: text("idempotency_key"),
    requestedAmount: text("requested_amount"),
    dispatch: text("dispatch"),
    statusUrl: text("status_url"),
    providerId: text("provider_id").notNull(),

    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    status: text("status").$type<RefundStatus>().notNull().default("pending"),
    reason: text("reason"),

    providerData: jsonb("provider_data").$type<Record<string, unknown>>().notNull().default({}),

    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex("polr_refund_request_idx").on(table.providerId, table.idempotencyKey),
    uniqueIndex("polr_refund_pending_local_idx")
      .on(table.orderId)
      .where(sql`${table.status} = 'pending' and ${table.idempotencyKey} is not null`),
    check("polr_refund_amount", sql`${table.amount} > 0`),
    check("polr_refund_status", sql`${table.status} in ('pending','completed','rejected')`),
    index("polr_refund_page_idx").on(table.providerId, table.createdAt, table.id),
    index("polr_refund_order_idx").on(table.orderId),
    index("polr_refund_status_idx").on(table.status),
  ],
);

export const webhookEvent = pgTable(
  "webhook_event",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull(),
    error: text("error"),
    traceId: text("trace_id"),
    receivedAt: timestamp("received_at").notNull(),
    processedAt: timestamp("processed_at"),
  },
  (table) => [
    uniqueIndex("polr_webhook_event_provider_unique").on(table.providerId, table.providerEventId),
    index("polr_webhook_event_status_idx").on(table.providerId, table.status),
  ],
);
