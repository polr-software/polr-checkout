import { describe, expect, it } from "vitest";

import { createCheckout } from "../core/create-checkout";
import { nodePostgresDatabase } from "../database/node-postgres";
import { orderStatusAt } from "../order/payment-window";

describe("local payment window", () => {
  it("expires only pending orders at the inclusive deadline", () => {
    const expiresAt = new Date("2026-03-29T01:00:00Z");
    const at = expiresAt.getTime();
    expect(orderStatusAt({ status: "pending", expiresAt }, at - 1)).toBe("pending");
    expect(orderStatusAt({ status: "pending", expiresAt }, at)).toBe("expired");
    expect(orderStatusAt({ status: "pending", expiresAt: null }, at)).toBe("pending");
    for (const status of [
      "paid",
      "failed",
      "returned",
      "cancelled",
      "expired",
      "partially_refunded",
      "refunded",
    ] as const)
      expect(orderStatusAt({ status, expiresAt }, at + 1)).toBe(status);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 1_000_000_000_000, Number.MAX_SAFE_INTEGER])(
    "rejects an invalid expiresIn (%s) before using the database or provider",
    (expiresIn) => {
      expect(() =>
        createCheckout({
          expiresIn,
          database: nodePostgresDatabase("postgres://unused@local.invalid/test"),
          provider: {
            id: "test",
            name: "Test",
            createAdapter() {
              throw Error("Unexpected adapter creation");
            },
          },
        }),
      ).toThrow("Invalid expiresIn");
    },
  );
});
