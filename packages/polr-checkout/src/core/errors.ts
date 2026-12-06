type RawError<K extends string = string> = {
  readonly code: K;
  message: string;
};

function defineErrorCodes<const T extends Record<string, string>>(codes: T) {
  return Object.fromEntries(
    Object.entries(codes).map(([code, message]) => [code, { code, message }]),
  ) as {
    [K in keyof T & string]: RawError<K>;
  };
}

export const POLR_ERROR_CODES = defineErrorCodes({
  IDEMPOTENCY_CONFLICT: "This operation key belongs to a different request",
  OPERATION_BUSY: "Operation in progress or awaiting reconciliation",
  INVALID_INPUT: "Invalid checkout input",
  DATABASE_REQUIRED: "A database adapter is required",
  PROVIDER_REQUEST_REJECTED: "The provider definitively rejected this request",
  PROVIDER_ACCOUNT_MISMATCH: "Provider alias is unbound or belongs to a different account",
  PROVIDER_REQUIRED: "A provider is required",
  PROVIDER_INVALID_CONFIG: "Provider config is invalid",
  PROVIDER_ID_MISMATCH: "Provider webhook route does not match the configured provider",
  PROVIDER_SIGNATURE_INVALID: "Provider webhook signature is invalid",
  PROVIDER_SIGNATURE_MISSING: "Provider webhook signature is missing",
  PROVIDER_TRANSACTION_FAILED: "Provider transaction request failed",
  PROVIDER_VERIFY_FAILED: "Provider transaction verification failed",
  PROVIDER_WEBHOOK_INVALID: "Provider webhook payload is invalid",
  PROVIDER_MERCHANT_MISMATCH: "Provider webhook came from a different merchant",
  PROVIDER_REFUND_UNSUPPORTED: "Provider does not support refunds",
  PROVIDER_REFUND_FAILED: "Provider refund request failed",

  ORDER_NOT_FOUND: "Order not found",
  ORDER_EXPIRED: "The local payment window has closed",
  ORDER_AMOUNT_MISMATCH: "Provider notification amount does not match order",
  ORDER_CURRENCY_MISMATCH: "Provider notification currency does not match order",
  ORDER_ALREADY_PAID: "Order has already been marked paid",
  ORDER_INVALID_STATE: "Order is in a state that cannot be transitioned",
  ORDER_NOT_REFUNDABLE: "Order is not in a refundable state",

  REFUND_NOT_FOUND: "Refund not found",
  REFUND_AMOUNT_EXCEEDS: "Refund amount exceeds the refundable amount",

  AMOUNT_INVALID: "Order amount is invalid (must be a positive integer in minor units)",
  AMOUNT_BELOW_MINIMUM: "Order total is below the configured minimum",
  ITEMS_REQUIRED: "At least one item is required to create an order",
  ITEMS_INVALID: "Order items are invalid",
  CUSTOMER_REQUIRED: "Customer email and name are required",

  SHIPPING_ADDRESS_REQUIRED: "A delivery address is required to resolve shipping",
  SHIPPING_NOT_AVAILABLE: "Shipping is not available for the provided address",
  SHIPPING_RESOLVER_MISSING: "shipping resolver is not configured",

  BASEPATH_INVALID: "basePath must start with a leading slash",
  APP_URL_INVALID: "appUrl must be an absolute URL (e.g. https://shop.example.com)",
  RETURN_URL_REQUIRED: "A returnUrl is required: pass it to createOrder or set options.returnUrl",
});

export type PolrErrorCode = keyof typeof POLR_ERROR_CODES;

const httpStatus = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

export class PolrError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(status: keyof typeof httpStatus, error: RawError, message?: string) {
    super(message ?? error.message);
    this.name = "PolrError";
    this.statusCode = httpStatus[status];
    this.code = error.code;
  }

  static from(status: keyof typeof httpStatus, error: RawError, message?: string) {
    return new PolrError(status, error, message);
  }
}
