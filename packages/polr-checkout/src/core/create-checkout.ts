import { webhookResponse } from "../webhook/handler";
import * as orders from "../order/order.service";
import * as refunds from "../refund/refund.service";
import type { PolrInstance } from "../types/instance";
import type { ExactOptions, PolrOptions } from "../types/options";
import { createContext } from "./context";

/** Creates a server-side checkout instance and its Fetch-compatible webhook handler. */
export function createCheckout<const TOptions extends PolrOptions>(
  options: ExactOptions<TOptions>,
): PolrInstance<TOptions> {
  const ctx = createContext(options);
  return {
    options,

    handler: (request) => webhookResponse(ctx, request),
    createOrder: (input) => orders.createOrder(ctx, input),
    listOrders: (input) => orders.listOrders(ctx, input),
    cancelOrder: (input) => orders.cancelOrder(ctx, input),
    resolveShipping: (input) => orders.resolveShipping(ctx, input),
    refundOrder: (input) => refunds.refundOrder(ctx, input),
    listRefunds: (input) => refunds.listRefunds(ctx, input),
    async getOrder(id) {
      const row = await orders.getOrder(ctx, id);
      return row && orders.toOrderResult(row);
    },
    async syncOrder(input) {
      const row = await orders.syncOrder(ctx, input);
      return row && orders.toOrderResult(row);
    },
    async getRefund(id) {
      const row = await refunds.getRefund(ctx, id);
      return row && refunds.toRefundResult(row);
    },
    async syncRefund(input) {
      const row = await refunds.syncRefund(ctx, input);
      return row && refunds.toRefundResult(row);
    },
  };
}
