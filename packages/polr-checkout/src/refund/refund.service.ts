import type { PolrContext } from "../core/context";
import { PolrError, POLR_ERROR_CODES } from "../core/errors";
import { validateKey } from "../core/validation";
import { deliverHooks, emitEvent, toEventPayload, toRefundEventPayload } from "../core/events";
import { getOrder } from "../order/order.service";
import type { RefundStatus, StoredRefund } from "../types/models";

export type GetRefundResult = ReturnType<typeof toRefundResult>;
export interface RefundOrderInput {
  id: string;
  idempotencyKey: string;
  amount: number | "remaining";
  reason?: string;
}

export interface RefundOrderResult {
  refundId: string;
  status: RefundStatus;
  amount: number;
}

export interface SyncRefundInput {
  confirmedUnsentAttempt?: string;
  id: string;
  refundId: string;
}

export interface ListRefundsInput {
  orderId?: string;
  status?: RefundStatus;
  limit?: number;
  before?: { createdAt: Date; id: string };
}

export interface ListRefundsResult {
  refunds: GetRefundResult[];
  hasMore: boolean;
}

export async function refundOrder(
  ctx: PolrContext,
  input: RefundOrderInput,
): Promise<RefundOrderResult> {
  validateKey(input.idempotencyKey);
  if (
    input.amount !== "remaining" &&
    (!Number.isInteger(input.amount) || input.amount <= 0 || input.amount > 2147483647)
  )
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.AMOUNT_INVALID);
  const order = await getOrder(ctx, input.id);
  if (!order) throw PolrError.from("NOT_FOUND", POLR_ERROR_CODES.ORDER_NOT_FOUND);
  if (!ctx.provider.refund)
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_REFUND_UNSUPPORTED);
  let refund = await ctx.store.getRefundByKey(order.providerId, input.idempotencyKey);
  if (!refund) {
    if (
      order.providerReturnedAt ||
      !order.providerTransactionId ||
      !["paid", "partially_refunded"].includes(order.status)
    )
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_NOT_REFUNDABLE);
    if (typeof input.amount === "number" && input.amount > order.amount - order.refundedAmount)
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.REFUND_AMOUNT_EXCEEDS);
    const id = crypto.randomUUID().replaceAll("-", "");
    refund = await ctx.store.reserveRefund(
      {
        id,
        orderId: order.id,
        providerId: order.providerId,
        reason: input.reason ?? null,
        idempotencyKey: input.idempotencyKey,
        statusUrl: ctx.statusUrl,
      },
      input.amount,
    );
    if (!refund) throw PolrError.from("CONFLICT", POLR_ERROR_CODES.OPERATION_BUSY);
    if (refund.id === id)
      await emitEvent(ctx, "refund.created", {
        order: toEventPayload(order),
        refund: toRefundEventPayload(refund),
      });
  }
  if (
    refund.orderId !== order.id ||
    refund.requestedAmount !== String(input.amount) ||
    refund.reason !== (input.reason ?? null)
  )
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.IDEMPOTENCY_CONFLICT);
  if (refund.dispatch === "ready") refund = await submitRefund(ctx, refund, "ready");
  return { refundId: refund.id, status: refund.status, amount: refund.amount };
}

async function submitRefund(ctx: PolrContext, refund: StoredRefund, expected: string) {
  if (!ctx.provider.refund) throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_NOT_REFUNDABLE);
  const attempt = await ctx.store.claimDispatch("refund", refund.id, expected);
  if (attempt) {
    const order = await getOrder(ctx, refund.orderId);
    if (!order?.providerTransactionId || !order.paidAt)
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_NOT_REFUNDABLE);
    let result;
    if (order.providerReturnedAt || refund.amount > order.amount - order.refundedAmount) {
      // An external refund may have settled while this request was waiting to be sent.
      result = { status: "rejected" as const, refundId: refund.id };
    } else {
      try {
        result = await ctx.provider.refund({
          orderId: order.id,
          providerTransactionId: order.providerTransactionId,
          refundId: refund.id,
          amount: refund.amount,
          currency: refund.currency,
          reason: refund.reason ?? undefined,
          statusUrl: refund.statusUrl ?? ctx.statusUrl,
        });
      } catch (error) {
        if (
          error instanceof PolrError &&
          error.code === POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED.code
        ) {
          result = { status: "rejected" as const, refundId: refund.id };
        } else {
          ctx.logger.warn({ refundId: refund.id, attempt }, "Refund needs reconciliation");
          return { ...refund, dispatch: attempt };
        }
      }
    }
    if (result && result.refundId !== refund.id)
      throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_REFUND_FAILED);
    if (result?.status === "pending") {
      try {
        await ctx.store.finishRefundDispatch(refund.id, attempt);
        return (await ctx.store.getRefund(refund.id))!;
      } catch {
        ctx.logger.warn(
          { refundId: refund.id, attempt },
          "Refund acknowledgment needs reconciliation",
        );
        return { ...refund, dispatch: attempt };
      }
    } else if (result)
      await applyRefundResolution(ctx, {
        refundId: refund.id,
        status: result.status,
        providerData: result.providerData,
      });
  }
  return (await ctx.store.getRefund(refund.id))!;
}

export async function syncRefund(
  ctx: PolrContext,
  input: SyncRefundInput,
): Promise<StoredRefund | null> {
  const refund = await getRefund(ctx, input.refundId);
  const order = await getOrder(ctx, input.id);
  if (!order || !refund || refund.orderId !== order.id)
    throw PolrError.from("NOT_FOUND", POLR_ERROR_CODES.REFUND_NOT_FOUND);
  if (refund.status !== "pending") {
    await deliverHooks(ctx, order);
    return refund;
  }
  const externalStatus = refund.providerData.notificationStatus;
  if (!refund.idempotencyKey && (externalStatus === "completed" || externalStatus === "rejected")) {
    await applyRefundResolution(ctx, { refundId: refund.id, status: externalStatus });
    return ctx.store.getRefund(refund.id);
  }
  if (refund.dispatch === "ready") return submitRefund(ctx, refund, "ready");
  if (!ctx.provider.syncRefund || !order.providerTransactionId) return refund;
  const result = await ctx.provider.syncRefund({
    orderAmount: order.amount,
    orderId: order.id,
    providerTransactionId: order.providerTransactionId,
    refundId: refund.id,
    amount: refund.amount,
    currency: refund.currency,
  });
  if (
    result.status === "unknown" &&
    refund.dispatch &&
    refund.dispatch === input.confirmedUnsentAttempt
  )
    return submitRefund(ctx, refund, refund.dispatch);
  if (result.status === "completed" || result.status === "rejected") {
    if (result.amount !== refund.amount)
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_AMOUNT_MISMATCH);
    await applyRefundResolution(ctx, {
      refundId: refund.id,
      status: result.status,
      providerData: result.providerData,
    });
  }
  return ctx.store.getRefund(refund.id);
}

export async function listRefunds(
  ctx: PolrContext,
  input: ListRefundsInput = {},
): Promise<ListRefundsResult> {
  await ctx.ensureAccount();
  const { refunds, hasMore } = await ctx.store.listRefunds({
    ...input,
    providerId: ctx.provider.id,
  });
  return { refunds: refunds.map(toRefundResult), hasMore };
}

export async function getRefund(ctx: PolrContext, id: string): Promise<StoredRefund | null> {
  await ctx.ensureAccount();
  const refund = await ctx.store.getRefund(id);
  return refund?.providerId === ctx.provider.id ? refund : null;
}

/**
 * Resolves a pending refund to `completed`/`rejected`, updates the order and
 * emits the matching events. Shared by `refundOrder`, the refund webhook and
 * `syncRefund`. Idempotent: a no-op when the refund is no longer pending.
 */
export async function applyRefundResolution(
  ctx: PolrContext,
  input: {
    refundId: string;
    status: "completed" | "rejected";
    providerData?: Record<string, unknown>;
  },
): Promise<void> {
  const result = await ctx.store.setRefundStatus({
    id: input.refundId,
    notify: !!ctx.options.hooks?.orderRefunded,
    status: input.status,
    providerData: input.providerData,
  });
  if (!result) {
    const refund = await getRefund(ctx, input.refundId);
    if (!refund || refund.status !== input.status)
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
    const order = await getOrder(ctx, refund.orderId);
    if (order) await deliverHooks(ctx, order);
    return;
  }

  const orderPayload = toEventPayload(result.order);
  const refundPayload = toRefundEventPayload(result.refund);

  if (result.refund.status === "completed") {
    await emitEvent(ctx, "refund.completed", { order: orderPayload, refund: refundPayload });
    await deliverHooks(ctx, result.order);
  } else {
    await emitEvent(ctx, "refund.rejected", { order: orderPayload, refund: refundPayload });
  }
}

export function toRefundResult(row: StoredRefund) {
  return {
    ...toRefundEventPayload(row),
    providerId: row.providerId,
    dispatch: row.dispatch,
    updatedAt: row.updatedAt,
  };
}
