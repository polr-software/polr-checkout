import type { PolrContext } from "./context";
import { PolrError, POLR_ERROR_CODES } from "./errors";
import { orderStatusAt } from "../order/payment-window";
import type { StoredOrder, StoredRefund } from "../types/models";
import type {
  PolrEventName,
  PolrEventMap,
  PolrOrderEventPayload,
  PolrRefundEventPayload,
} from "../types/events";
export function toEventPayload(row: StoredOrder, asOf = Date.now()): PolrOrderEventPayload {
  return {
    id: row.id,
    status: orderStatusAt(row, asOf),
    amount: row.amount,
    subtotal: row.subtotal,
    currency: row.currency,
    description: row.description,
    customer: row.customer,
    items: row.items,
    shipping: row.shipping,
    metadata: row.metadata,
    providerId: row.providerId,
    providerTransactionId: row.providerTransactionId,
    expiresAt: row.expiresAt && new Date(row.expiresAt),
    paidAt: row.paidAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
  };
}

export function toRefundEventPayload(row: StoredRefund): PolrRefundEventPayload {
  return {
    id: row.id,
    orderId: row.orderId,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    reason: row.reason,
    createdAt: row.createdAt,
  };
}

export async function emitEvent<TName extends PolrEventName>(
  ctx: PolrContext,
  name: TName,
  payload: PolrEventMap[TName],
): Promise<void> {
  const handlers = ctx.options.events;
  if (!handlers) return;

  const event = { name, payload } as { name: TName; payload: PolrEventMap[TName] };

  try {
    const direct = handlers[name];
    if (direct) await direct(event as never);
  } catch (error) {
    ctx.logger.error({ err: error, event: name }, "event handler failed");
  }

  try {
    const wildcard = handlers["*"];
    if (wildcard) {
      await wildcard({
        event: event as { name: PolrEventName; payload: PolrEventMap[PolrEventName] },
      });
    }
  } catch (error) {
    ctx.logger.error({ err: error, event: name }, "wildcard event handler failed");
  }
}

export async function deliverHooks(ctx: PolrContext, order: StoredOrder) {
  if (order.paidHookPending && ctx.options.hooks?.orderPaid) {
    await ctx.options.hooks.orderPaid({ order: toEventPayload(order) });
    await ctx.store.acknowledgeHook(order.id, "paid");
  }
  if (order.refundHookId && ctx.options.hooks?.orderRefunded) {
    const refund = await ctx.store.getRefund(order.refundHookId);
    if (!refund || refund.orderId !== order.id || refund.providerId !== order.providerId)
      throw PolrError.from("CONFLICT", POLR_ERROR_CODES.REFUND_NOT_FOUND);
    await ctx.options.hooks.orderRefunded({
      order: toEventPayload(order),
      refund: toRefundEventPayload(refund),
    });
    await ctx.store.acknowledgeHook(order.id, "refunded", refund.id);
  }
}
