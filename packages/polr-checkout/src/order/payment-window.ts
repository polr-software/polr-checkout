import { PolrError, POLR_ERROR_CODES } from "../core/errors";
import type { OrderStatus, StoredOrder } from "../types/models";

export function paymentDeadline(createdAt: Date, expiresIn?: number): Date | null {
  if (expiresIn === undefined) return null;
  if (Number.isSafeInteger(expiresIn) && expiresIn > 0) {
    const timestamp = createdAt.getTime() + expiresIn * 1000;
    // PostgreSQL rejects the expanded ISO years produced by Date.toISOString().
    if (timestamp < Date.UTC(10_000, 0, 1)) return new Date(timestamp);
  }
  throw PolrError.from(
    "BAD_REQUEST",
    POLR_ERROR_CODES.INVALID_INPUT,
    "Invalid expiresIn (seconds)",
  );
}

export function orderStatusAt(
  order: Pick<StoredOrder, "status" | "expiresAt">,
  at = Date.now(),
): OrderStatus {
  return order.status === "pending" && order.expiresAt !== null && order.expiresAt.getTime() <= at
    ? "expired"
    : order.status;
}
