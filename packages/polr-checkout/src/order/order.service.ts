import { deliverHooks, emitEvent, toEventPayload } from "../core/events";
import type { PolrContext } from "../core/context";
import { PolrError, POLR_ERROR_CODES } from "../core/errors";
import { validateKey } from "../core/validation";
import { orderStatusAt, paymentDeadline } from "./payment-window";
import type { NormalizedAddress } from "../providers/provider";
import type { ShippingResult } from "../shipping/shipping";
import type {
  NewStoredOrder,
  OrderCustomer,
  OrderItem,
  OrderShippingSnapshot,
  OrderStatus,
  StoredOrder,
} from "../types/models";

export interface CreateOrderInput {
  idempotencyKey: string;
  description: string;
  currency?: string;
  items: ReadonlyArray<{
    id?: string;
    name: string;
    quantity: number;
    unitAmount: number;
    metadata?: Record<string, string>;
  }>;
  customer: {
    email: string;
    name: string;
    phone?: string | null;
    address?: NormalizedAddress | null;
  };
  shipping?: {
    mode: "delivery" | "pickup";
    address?: NormalizedAddress | null;
    coordinates?: { lat: number; lng: number } | null;
  };
  /**
   * Return URL for the buyer. Falls back to `options.returnUrl` when omitted.
   * May be relative when `appUrl` is configured. Supports the `{ORDER_ID}`
   * placeholder.
   */
  returnUrl?: string;
  metadata?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
}

export interface CreateOrderResult {
  id: string;
  status: OrderStatus;
  expiresAt: Date | null;
  error: string | null;
  paymentUrl: string | null;
  amount: number;
  subtotal: number;
  currency: string;
  shipping: OrderShippingSnapshot | null;
}

export type GetOrderResult = ReturnType<typeof toOrderResult>;

export interface ListOrdersInput {
  status?: OrderStatus;
  limit?: number;
  before?: { createdAt: Date; id: string };
}

export interface ListOrdersResult {
  orders: GetOrderResult[];
  hasMore: boolean;
}

export interface CancelOrderInput {
  id: string;
  reason?: string;
}

export interface CancelOrderResult {
  id: string;
  status: OrderStatus;
}

export interface SyncOrderInput {
  /** Retry only after confirming the old sender stopped and the provider did not accept its request. */
  confirmedUnsentAttempt?: string;
  id: string;
}

export type SyncOrderResult = GetOrderResult;

export interface ResolveShippingInput {
  address?: NormalizedAddress | null;
  coordinates?: { lat: number; lng: number } | null;
  cart?: ReadonlyArray<{ id?: string; quantity: number; unitAmount: number }>;
}

export type ResolveShippingResult = ShippingResult;

export async function createOrder(
  ctx: PolrContext,
  input: CreateOrderInput,
): Promise<CreateOrderResult> {
  validateKey(input.idempotencyKey);
  await ctx.ensureAccount();
  const requestHash = await hashRequest(input);
  let stored = await ctx.store.getOrderByKey(ctx.provider.id, input.idempotencyKey);
  if (!stored) {
    if (!input.items || input.items.length === 0) {
      throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.ITEMS_REQUIRED);
    }
    const items = input.items.map(normalizeItem);
    const subtotal = items.reduce((sum, item) => sum + item.unitAmount * item.quantity, 0);
    if (!Number.isSafeInteger(subtotal) || subtotal <= 0 || subtotal > 2147483647) {
      throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.AMOUNT_INVALID);
    }

    const customer = normalizeCustomer(input.customer);
    const currency = (input.currency ?? ctx.defaultCurrency).toUpperCase();
    const shipping = await resolveShippingForOrder(ctx, input);
    const amount = subtotal + (shipping?.amount ?? 0);

    if (
      !Number.isInteger(amount) ||
      amount < subtotal ||
      amount > 2147483647 ||
      !/^[A-Z]{3}$/.test(currency)
    ) {
      throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.AMOUNT_INVALID);
    }
    if (amount < ctx.minOrderAmount) {
      throw PolrError.from(
        "BAD_REQUEST",
        POLR_ERROR_CODES.AMOUNT_BELOW_MINIMUM,
        `Order total ${amount} is below the minimum ${ctx.minOrderAmount}`,
      );
    }

    const id = crypto.randomUUID();
    const rawReturnUrl = input.returnUrl ?? ctx.options.returnUrl;
    if (!rawReturnUrl) {
      throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.RETURN_URL_REQUIRED);
    }
    const returnUrl = resolvePublicUrl(ctx, rawReturnUrl.replaceAll("{ORDER_ID}", id));
    const statusUrl = ctx.statusUrl;
    const metadata = input.metadata ?? {};
    const createdAt = new Date();

    const orderRow: NewStoredOrder = {
      id,
      status: "pending",
      createdAt,
      expiresAt: paymentDeadline(createdAt, ctx.options.expiresIn),
      amount,
      subtotal,
      currency,
      description: input.description,
      items,
      shipping: shipping
        ? {
            amount: shipping.amount,
            label: shipping.label,
            zoneId: shipping.zoneId,
            address: input.shipping?.address ?? customer.address ?? null,
          }
        : null,
      customer,
      providerId: ctx.provider.id,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      dispatch: "ready",
      statusUrl,
      providerOptions: input.providerOptions,
      metadata,
      returnUrl,
    };

    stored = await ctx.store.createOrder(orderRow);
    if (stored.id === id) await emitEvent(ctx, "order.created", { order: toEventPayload(stored) });
  }
  if (stored.requestHash !== requestHash)
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.IDEMPOTENCY_CONFLICT);
  if (stored.dispatch === "ready") stored = await registerOrder(ctx, stored, "ready");
  const { status, expiresAt, paymentUrl } = toOrderResult(stored);
  return {
    id: stored.id,
    status,
    expiresAt,
    error: stored.error,
    paymentUrl,
    amount: stored.amount,
    subtotal: stored.subtotal,
    currency: stored.currency,
    shipping: stored.shipping,
  };
}

async function hashRequest(input: CreateOrderInput) {
  const json = JSON.stringify(input, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function registerOrder(ctx: PolrContext, order: StoredOrder, expected: string) {
  const attempt =
    orderStatusAt(order) === "pending"
      ? await ctx.store.claimDispatch("order", order.id, expected)
      : null;
  if (attempt) {
    let result;
    try {
      if (orderStatusAt(order) === "expired")
        throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_EXPIRED);
      result = await ctx.provider.createTransaction({
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        description: order.description,
        customer: order.customer,
        items: order.items,
        shipping: order.shipping,
        returnUrl: order.returnUrl!,
        statusUrl: order.statusUrl!,
        expiresAt: order.expiresAt && new Date(order.expiresAt),
        metadata: order.metadata,
        providerOptions: order.providerOptions ?? undefined,
      });
    } catch (error) {
      if (
        error instanceof PolrError &&
        error.code === POLR_ERROR_CODES.ORDER_EXPIRED.code &&
        orderStatusAt(order) === "expired"
      ) {
        await ctx.store.finishRegistration(order.id, attempt, {});
      } else if (
        error instanceof PolrError &&
        error.code === POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED.code
      ) {
        const failed = await ctx.store.setOrderFailed({ id: order.id, attempt, error: error.code });
        if (failed)
          await emitEvent(ctx, "order.failed", {
            order: toEventPayload(failed),
            error: failed.error,
          });
      } else {
        ctx.logger.warn({ orderId: order.id, attempt }, "Registration needs reconciliation");
      }
    }
    if (result) {
      try {
        await ctx.store.finishRegistration(
          order.id,
          attempt,
          { ...result.providerData, paymentUrl: result.paymentUrl },
          result.providerTransactionId,
        );
      } catch {
        ctx.logger.warn(
          { orderId: order.id, attempt },
          "Registration acknowledgment needs reconciliation",
        );
      }
    }
  }
  return (await ctx.store.getOrder(order.id))!;
}

export async function getOrder(ctx: PolrContext, id: string): Promise<StoredOrder | null> {
  await ctx.ensureAccount();
  const order = await ctx.store.getOrder(id);
  return order?.providerId === ctx.provider.id ? order : null;
}

export async function syncOrder(
  ctx: PolrContext,
  input: SyncOrderInput,
): Promise<StoredOrder | null> {
  const existing = await getOrder(ctx, input.id);
  if (!existing) return null;
  await deliverHooks(ctx, existing);
  if (orderStatusAt(existing) === "pending" && existing.dispatch === "ready")
    return registerOrder(ctx, existing, "ready");
  if (existing.status === "returned" || !ctx.provider.syncTransaction)
    return getOrder(ctx, input.id);

  const synced = await ctx.provider.syncTransaction({
    amount: existing.amount,
    currency: existing.currency,
    orderId: existing.id,
    providerData: existing.providerData,
    providerTransactionId: existing.providerTransactionId,
  });

  if (
    orderStatusAt(existing) === "pending" &&
    synced.status === "missing" &&
    existing.dispatch &&
    existing.dispatch === input.confirmedUnsentAttempt
  ) {
    return registerOrder(ctx, existing, existing.dispatch);
  }
  if (existing.paidAt && synced.status !== "returned") return getOrder(ctx, input.id);
  if (synced.status === "pending" || synced.status === "missing") return getOrder(ctx, input.id);
  if (synced.status === "paid" || synced.status === "requires_verification") {
    if (synced.status === "requires_verification" && !ctx.provider.verifyTransaction)
      throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
    return processProviderPaidOrder(ctx, {
      amount: synced.amount,
      currency: synced.currency,
      id: existing.id,
      providerData: synced.providerData,
      providerTransactionId: synced.providerTransactionId,
      verified: synced.status === "paid",
    });
  }

  if (synced.status !== "failed" && synced.status !== "returned")
    throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
  const failed = await ctx.store.setOrderFailed({
    returned: synced.status === "returned",
    error: synced.error ?? "Provider reported failed payment",
    id: existing.id,
    providerData: synced.providerData,
    providerTransactionId: synced.providerTransactionId ?? existing.providerTransactionId,
  });

  if (failed && !failed.paidAt) {
    await emitEvent(ctx, "order.failed", {
      error: failed.error,
      order: toEventPayload(failed),
    });
  }

  return failed ?? (await getOrder(ctx, existing.id));
}

export async function listOrders(
  ctx: PolrContext,
  input: ListOrdersInput = {},
): Promise<ListOrdersResult> {
  await ctx.ensureAccount();
  const asOf = new Date();
  const { orders, hasMore } = await ctx.store.listOrders({
    ...input,
    providerId: ctx.provider.id,
    asOf,
  });
  return { orders: orders.map((row) => toOrderResult(row, asOf.getTime())), hasMore };
}

export async function cancelOrder(
  ctx: PolrContext,
  input: CancelOrderInput,
): Promise<CancelOrderResult> {
  const existing = await getOrder(ctx, input.id);
  if (!existing) {
    throw PolrError.from("NOT_FOUND", POLR_ERROR_CODES.ORDER_NOT_FOUND);
  }
  if (existing.status === "cancelled") return { id: existing.id, status: existing.status };
  if (orderStatusAt(existing) !== "pending") {
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  }
  const updated = (await ctx.store.setOrderCancelled(input)) ?? (await getOrder(ctx, input.id));
  if (updated?.status !== "cancelled")
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  return { id: updated.id, status: updated.status };
}

export async function resolveShipping(
  ctx: PolrContext,
  input: ResolveShippingInput,
): Promise<ShippingResult | null> {
  if (!ctx.options.shipping) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.SHIPPING_RESOLVER_MISSING);
  }
  const result = await ctx.options.shipping.resolve(input);
  if (
    result &&
    (!Number.isSafeInteger(result.amount) || result.amount < 0 || result.amount > 2147483647)
  )
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.AMOUNT_INVALID);
  return result;
}

export async function processProviderPaidOrder(
  ctx: PolrContext,
  input: {
    id: string;
    amount: number;
    currency: string;
    verified?: boolean;
    providerTransactionId?: string | null;
    providerData?: Record<string, unknown>;
  },
): Promise<StoredOrder> {
  const providerTransactionId = input.providerTransactionId;
  if (!providerTransactionId) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED,
      `providerTransactionId is required for order ${input.id}`,
    );
  }

  const existing = await getOrder(ctx, input.id);
  if (!existing) {
    throw PolrError.from("NOT_FOUND", POLR_ERROR_CODES.ORDER_NOT_FOUND);
  }
  if (existing.amount !== input.amount) {
    throw PolrError.from(
      "CONFLICT",
      POLR_ERROR_CODES.ORDER_AMOUNT_MISMATCH,
      `Provider amount ${input.amount} does not match order amount ${existing.amount}`,
    );
  }
  if (
    typeof input.currency !== "string" ||
    existing.currency.toUpperCase() !== input.currency.toUpperCase()
  ) {
    throw PolrError.from(
      "CONFLICT",
      POLR_ERROR_CODES.ORDER_CURRENCY_MISMATCH,
      `Provider currency ${input.currency} does not match order currency ${existing.currency}`,
    );
  }
  if (existing.providerTransactionId && existing.providerTransactionId !== providerTransactionId)
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  if (existing.paidAt) {
    await deliverHooks(ctx, existing);
    return existing;
  }
  if (existing.status === "returned")
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  if (!input.verified && ctx.provider.verifyTransaction) {
    const transaction = {
      amount: input.amount,
      currency: input.currency,
      orderId: input.id,
      providerTransactionId,
    };
    try {
      await ctx.provider.verifyTransaction(transaction);
    } catch (error) {
      // A previous verify may have succeeded even though its response was lost.
      const state = await ctx.provider.syncTransaction?.(transaction);
      if (
        state?.status !== "paid" ||
        state.amount !== input.amount ||
        state.currency !== input.currency ||
        state.providerTransactionId !== providerTransactionId
      )
        throw error;
    }
  }

  const updated = await ctx.store.setOrderPaid({
    notify: !!ctx.options.hooks?.orderPaid,
    id: input.id,
    providerData: input.providerData,
    providerTransactionId,
  });
  const paidOrder = updated ?? (await ctx.store.getOrder(input.id));
  if (!paidOrder?.paidAt || paidOrder.providerTransactionId !== providerTransactionId) {
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  }
  if (updated) {
    await emitEvent(ctx, "order.paid", { order: toEventPayload(updated) });
  }
  await deliverHooks(ctx, paidOrder);

  return paidOrder;
}

export function toOrderResult(row: StoredOrder, asOf = Date.now()) {
  const payload = toEventPayload(row, asOf);
  return {
    ...payload,
    refundedAmount: row.refundedAmount,
    providerReturnedAt: row.providerReturnedAt,
    cancelReason: row.cancelReason,
    error: row.error,
    updatedAt: row.updatedAt,
    dispatch: row.dispatch,
    paymentUrl:
      payload.status === "pending" &&
      typeof row.providerData.paymentUrl === "string" &&
      (row.expiresAt === null || row.expiresAt.getTime() > Date.now())
        ? row.providerData.paymentUrl
        : null,
  };
}

async function resolveShippingForOrder(
  ctx: PolrContext,
  input: CreateOrderInput,
): Promise<ShippingResult | null> {
  if (!input.shipping || input.shipping.mode === "pickup") return null;
  if (!ctx.options.shipping) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.SHIPPING_RESOLVER_MISSING);
  }
  if (!input.shipping.address && !input.shipping.coordinates) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.SHIPPING_ADDRESS_REQUIRED);
  }

  const result = await resolveShipping(ctx, {
    address: input.shipping.address ?? null,
    coordinates: input.shipping.coordinates ?? null,
    cart: input.items,
  });
  if (!result || !result.deliverable) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.SHIPPING_NOT_AVAILABLE);
  }
  return result;
}

function normalizeItem(item: CreateOrderInput["items"][number]): OrderItem {
  if (!item.name || item.quantity <= 0 || !Number.isInteger(item.quantity)) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.ITEMS_INVALID);
  }
  if (!Number.isInteger(item.unitAmount) || item.unitAmount < 0) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.ITEMS_INVALID);
  }
  return {
    id: item.id,
    name: item.name,
    quantity: item.quantity,
    unitAmount: item.unitAmount,
    metadata: item.metadata,
  };
}

function normalizeCustomer(customer: CreateOrderInput["customer"]): OrderCustomer {
  if (!customer?.email?.trim() || !customer.name?.trim()) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.CUSTOMER_REQUIRED);
  }
  return {
    email: customer.email.trim(),
    name: customer.name.trim(),
    phone: customer.phone ?? null,
    address: customer.address ?? null,
  };
}

function resolvePublicUrl(ctx: PolrContext, value: string): string {
  let url;
  try {
    url = new URL(value, ctx.appUrl);
  } catch {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.RETURN_URL_REQUIRED);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.INVALID_INPUT);
  return url.href;
}
