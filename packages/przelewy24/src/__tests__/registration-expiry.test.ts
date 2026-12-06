import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderTransactionInput } from "@polr-software/checkout";
import { createPrzelewy24Provider } from "../przelewy24-provider";

const now = Date.UTC(2026, 0, 10, 12);
const input: ProviderTransactionInput = {
  orderId: "order",
  amount: 1000,
  currency: "PLN",
  description: "Order",
  items: [{ name: "Book", unitAmount: 1000, quantity: 1 }],
  customer: { name: "Reader", email: "reader@example.org" },
  shipping: null,
  returnUrl: "https://shop.example/return",
  statusUrl: "https://shop.example/status",
};

function setup(timeLimit?: number) {
  const fetch = vi.fn().mockResolvedValue({ data: { token: "token" }, responseCode: 0 });
  const provider = createPrzelewy24Provider(
    {
      merchantId: 123,
      apiKey: "test",
      crcKey: "test",
      defaults: timeLimit === undefined ? {} : { timeLimit },
    },
    { fetch, trnRequestUrl: (token) => "https://processor.invalid/" + token },
  );
  return { provider, fetch };
}

afterEach(() => vi.restoreAllMocks());

describe("P24 registration deadline", () => {
  it.each([
    [1, 1],
    [60_000, 1],
    [60_001, 2],
    [99 * 60_000, 99],
  ])("sends the remaining %i ms as %i payable minutes", async (remaining, minutes) => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { provider, fetch } = setup(5);
    await provider.createTransaction({
      ...input,
      expiresAt: new Date(now + remaining),
      providerOptions: { timeLimit: 0 },
    });
    expect(fetch).toHaveBeenCalledWith("/transaction/register", {
      method: "POST",
      body: expect.objectContaining({ timeLimit: minutes }),
    });
  });

  it.each([
    [0, "ORDER_EXPIRED"],
    [-1, "ORDER_EXPIRED"],
    [99 * 60_000 + 1, "PROVIDER_REQUEST_REJECTED"],
  ] as const)(
    "does not send an expired or unrepresentable window (%i ms)",
    async (remaining, code) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { provider, fetch } = setup();
      await expect(
        provider.createTransaction({ ...input, expiresAt: new Date(now + remaining) }),
      ).rejects.toMatchObject({ code });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("uses the original P24 defaults and overrides when the local deadline is absent", async () => {
    for (const [configured, override, expected] of [
      [undefined, undefined, 15],
      [6, undefined, 6],
      [6, 0, 0],
    ]) {
      const { provider, fetch } = setup(configured);
      await provider.createTransaction({
        ...input,
        expiresAt: null,
        providerOptions: { timeLimit: override },
      });
      expect(fetch).toHaveBeenCalledWith("/transaction/register", {
        method: "POST",
        body: expect.objectContaining({ timeLimit: expected }),
      });
    }
  });
});
