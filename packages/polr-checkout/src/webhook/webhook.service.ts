import type { PolrContext } from "../core/context";
import { PolrError, POLR_ERROR_CODES } from "../core/errors";
import { processProviderPaidOrder, getOrder } from "../order/order.service";
import { applyRefundResolution } from "../refund/refund.service";
import type {
  NormalizedNotification,
  NormalizedPaymentNotification,
  NormalizedRefundNotification,
} from "../providers/provider";

export interface HandleWebhookInput {
  body: string;
  headers: Record<string, string>;
}

function errorDetail(error: unknown): string {
  return error instanceof PolrError ? error.code : "PROCESSING_FAILED";
}

async function processNotification(
  ctx: PolrContext,
  notification: NormalizedNotification,
): Promise<void> {
  if (notification.kind === "refund") {
    return processRefundNotification(ctx, notification);
  }
  return processPaymentNotification(ctx, notification);
}

async function processPaymentNotification(
  ctx: PolrContext,
  notification: NormalizedPaymentNotification,
): Promise<void> {
  if (notification.originAmount !== undefined && notification.originAmount !== notification.amount)
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_AMOUNT_MISMATCH);
  await processProviderPaidOrder(ctx, {
    amount: notification.amount,
    currency: notification.currency,
    id: notification.orderId,
    providerData: {
      providerMethodId: notification.providerMethodId ?? null,
    },
    providerTransactionId: notification.providerTransactionId,
  });
}

async function processRefundNotification(
  ctx: PolrContext,
  notification: NormalizedRefundNotification,
): Promise<void> {
  const order = await getOrder(ctx, notification.orderId);
  if (!order) {
    throw PolrError.from("NOT_FOUND", POLR_ERROR_CODES.ORDER_NOT_FOUND);
  }
  if (order.currency.toUpperCase() !== notification.currency.toUpperCase()) {
    throw PolrError.from(
      "CONFLICT",
      POLR_ERROR_CODES.ORDER_CURRENCY_MISMATCH,
      `Refund currency ${notification.currency} does not match order currency ${order.currency}`,
    );
  }

  if (
    !order.paidAt ||
    order.providerTransactionId !== notification.providerTransactionId ||
    !Number.isSafeInteger(notification.amount) ||
    notification.amount <= 0 ||
    notification.amount > order.amount
  ) {
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  }
  let refund = await ctx.store.getRefund(notification.refundId);
  if (!refund || (refund.orderId !== order.id && !refund.idempotencyKey)) {
    const externalId = JSON.stringify([
      ctx.provider.id,
      notification.providerTransactionId,
      notification.refundId,
    ]);
    refund = await ctx.store.createRefund({
      id: externalId,
      orderId: order.id,
      providerId: order.providerId,
      amount: notification.amount,
      currency: notification.currency,
      reason: null,
      status: "pending",
      providerData: { notificationStatus: notification.status },
    });
  }
  if (
    refund.providerId !== order.providerId ||
    refund.orderId !== order.id ||
    refund.amount !== notification.amount ||
    refund.currency !== order.currency
  ) {
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  }
  await applyRefundResolution(ctx, { refundId: refund.id, status: notification.status });
}

export async function handleWebhook(ctx: PolrContext, input: HandleWebhookInput): Promise<void> {
  const traceId = crypto.randomUUID();
  const startTime = Date.now();
  const notification = await ctx.provider.parseNotification({
    body: input.body,
    headers: input.headers,
  });
  ctx.logger.info(
    { orderId: notification.orderId, providerEventId: notification.providerEventId, traceId },
    "webhook received",
  );

  await ctx.ensureAccount();
  const shouldProcess = await ctx.store.beginWebhookEvent({
    payload: {
      orderId: notification.orderId,
      transactionId: notification.providerTransactionId,
      ...(notification.kind === "payment" ? { originAmount: notification.originAmount } : {}),
      amount: notification.amount,
      currency: notification.currency,
    },
    providerEventId: notification.providerEventId,
    providerId: ctx.provider.id,
    traceId,
    type: `${ctx.provider.id}.notification`,
  });
  if (shouldProcess === "busy")
    throw PolrError.from("SERVICE_UNAVAILABLE", POLR_ERROR_CODES.OPERATION_BUSY);
  if (shouldProcess === "processed") {
    ctx.logger.info(
      { providerEventId: notification.providerEventId, traceId },
      "webhook skipped (duplicate)",
    );
    return;
  }

  try {
    await processNotification(ctx, notification);
    const finished = await ctx.store.finishWebhookEvent({
      traceId,
      providerEventId: notification.providerEventId,
      providerId: ctx.provider.id,
      status: "processed",
    });
    if (!finished) throw PolrError.from("SERVICE_UNAVAILABLE", POLR_ERROR_CODES.OPERATION_BUSY);
    ctx.logger.info(
      { duration: Date.now() - startTime, orderId: notification.orderId, traceId },
      "webhook processed",
    );
  } catch (error) {
    ctx.logger.error(
      { error: errorDetail(error), orderId: notification.orderId, traceId },
      "webhook failed",
    );
    await ctx.store.finishWebhookEvent({
      error: errorDetail(error),
      traceId,
      providerEventId: notification.providerEventId,
      providerId: ctx.provider.id,
      status: "failed",
    });
    throw error;
  }
}
