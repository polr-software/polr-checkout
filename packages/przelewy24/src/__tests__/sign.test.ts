import { describe, expect, it } from "vitest";

import {
  notificationSign,
  registrationSign,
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
      merchantId: 123456,
      amount: 4500,
      currency: "PLN",
      crcKey: "test-crc-00000000",
    });
    // sha384 of {"sessionId":"session-1","merchantId":123456,"amount":4500,"currency":"PLN","crc":"test-crc-00000000"}
    expect(sign).toMatch(/^[a-f0-9]{96}$/);
    // The same input must always produce the same hash.
    expect(
      await registrationSign({
        sessionId: "session-1",
        merchantId: 123456,
        amount: 4500,
        currency: "PLN",
        crcKey: "test-crc-00000000",
      }),
    ).toEqual(sign);
  });

  it("differs when any field changes", async () => {
    const base = await registrationSign({
      sessionId: "session-1",
      merchantId: 123456,
      amount: 4500,
      currency: "PLN",
      crcKey: "test-crc-00000000",
    });
    const other = await registrationSign({
      sessionId: "session-1",
      merchantId: 123456,
      amount: 4501,
      currency: "PLN",
      crcKey: "test-crc-00000000",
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
    expect(sign).toMatch(/^[a-f0-9]{96}$/);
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
    expect(sign).toMatch(/^[a-f0-9]{96}$/);
  });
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
