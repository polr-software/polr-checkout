import { PolrError, POLR_ERROR_CODES } from "./errors";
import { paymentDeadline } from "../order/payment-window";
import type { PolrOptions } from "../types/options";

export function assertValidPolrOptions(options: PolrOptions): void {
  paymentDeadline(new Date(), options.expiresIn);
  if (
    (options.minOrderAmount !== undefined &&
      (!Number.isSafeInteger(options.minOrderAmount) || options.minOrderAmount < 0)) ||
    (options.currency !== undefined && !/^[a-z]{3}$/i.test(options.currency))
  )
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.INVALID_INPUT);
  if (!options.provider) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_REQUIRED);
  }
  if (!options.database?.store) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.DATABASE_REQUIRED);
  }
  if (options.basePath !== undefined && !/^\/(?:[\w-]+(?:\/[\w-]+)*\/?)?$/.test(options.basePath)) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.BASEPATH_INVALID,
      `basePath must start with "/", received "${options.basePath}"`,
    );
  }
  if (typeof options.provider.id !== "string" || !/^[\w-]+$/.test(options.provider.id)) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_INVALID_CONFIG);
  }
  if (options.appUrl !== undefined && !isAbsoluteUrl(options.appUrl)) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.APP_URL_INVALID,
      "appUrl must be a public HTTP(S) origin",
    );
  }
}

function isAbsoluteUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function validateKey(key: string) {
  if (typeof key !== "string" || !key.trim() || key.length > 200)
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.INVALID_INPUT);
}
