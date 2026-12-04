import { describe, expect, it } from "vitest";

import {
  notificationSign,
  registrationSign,
  refundNotificationSign,
  sha384OfJson,
  timingSafeEqualHex,
  verificationSign,
} from "../sign";

describe("sha384OfJson", () => {
  it("preserves insertion order", async () => {
    const a = await sha384OfJson({ a: 1, b: 2 });
    const b = await sha384OfJson({ b: 2, a: 1 });
    expect(a).not.toEqual(b);
  });

  it("produces a 96-char hex digest", async () => {
    await expect(sha384OfJson({ x: 1 })).resolves.toMatch(/^[a-f0-9]{96}$/);
  });
});

describe("registrationSign", () => {
  it("matches a known fixture", async () => {
    const sign = await registrationSign({
      sessionId: "session-1",
      merchantId: 123,
      amount: 4500,
      currency: "PLN",
      crcKey: "test-registration-crc",
    });
    expect(sign).toEqual(
      "90c4f7203a17f69632ad943c85db0af0c2b0b1e7d304f8b81193081c0c5fab95a25e49c587a187231afc889f8e658b30",
    );
  });

  it("differs when any field changes", async () => {
    const base = await registrationSign({
      sessionId: "session-1",
      merchantId: 123,
      amount: 4500,
      currency: "PLN",
      crcKey: "test-registration-crc",
    });
    const other = await registrationSign({
      sessionId: "session-1",
      merchantId: 123,
      amount: 4501,
      currency: "PLN",
      crcKey: "test-registration-crc",
    });
    expect(base).not.toEqual(other);
  });
});

describe("verificationSign", () => {
  it("includes orderId", async () => {
    const sign = await verificationSign({
      sessionId: "s",
      orderId: 123,
      amount: 100,
      currency: "PLN",
      crcKey: "k",
    });
    expect(sign).toBe(
      "1b119ffdc74fa772887a53848edb1d337a23b9a225b358473ffa7a24881ae08c6439f68ebe45cc697d7fee1223b959ca",
    );
  });
});

describe("notificationSign", () => {
  it("hashes all fields in fixed order", async () => {
    const sign = await notificationSign({
      merchantId: 1,
      posId: 1,
      sessionId: "s",
      amount: 100,
      originAmount: 100,
      currency: "PLN",
      orderId: 1,
      methodId: 154,
      statement: "stmt",
      crcKey: "k",
    });
    expect(sign).toBe(
      "bd91802e9a49917d511bbf56f5b6f9f160c29d47b6e0447932b1a1c36874e131388a23f6f94176d73fe90a6a311e72d4",
    );
  });
});

it("matches an independent refund notification digest", async () => {
  expect(
    await refundNotificationSign({
      orderId: 123,
      sessionId: "s",
      refundsUuid: "test-batch",
      merchantId: 1,
      amount: 100,
      currency: "PLN",
      status: 0,
      crcKey: "test-crc",
    }),
  ).toBe(
    "ade272f56b2a3035f1d9f054ab98b88b90ccb87910604f4974af1c3a43cb3da447bb8407975baf489fc44e6e9211d0f7",
  );
});

describe("timingSafeEqualHex", () => {
  it("returns true for identical hex strings", () => {
    const value = "abc123";
    expect(timingSafeEqualHex(value, value)).toBe(true);
  });

  it("returns false for different hex strings of equal length", () => {
    expect(timingSafeEqualHex("abc123", "abc124")).toBe(false);
  });

  it("returns false for different lengths", () => {
    expect(timingSafeEqualHex("abc", "abc123")).toBe(false);
  });

  it("rejects non-hex inputs", () => {
    expect(timingSafeEqualHex("not-hex!", "abc123")).toBe(false);
  });
});
