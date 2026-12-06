import {
  POLR_ERROR_CODES,
  PolrError,
  type NormalizedNotification,
  type NormalizedPaymentNotification,
  type NormalizedRefundNotification,
  type PaymentProvider,
  type PolrProviderConfig,
  type ProviderCheckResult,
  type ProviderRefundInput,
  type ProviderRefundResult,
  type ProviderSyncRefundInput,
  type ProviderSyncRefundResult,
  type ProviderSyncTransactionInput,
  type ProviderSyncTransactionResult,
  type ProviderTransactionInput,
  type ProviderTransactionResult,
  type ProviderVerifyInput,
} from "@polr-software/checkout";

import {
  createPrzelewy24Client,
  type Przelewy24Client,
  type Przelewy24Mode,
} from "./przelewy24-client";
import {
  notificationSign,
  refundNotificationSign,
  registrationSign,
  timingSafeEqualHex,
  verificationSign,
} from "./sign";

/** All credentials live with the constructor; nothing is read from env. */
export interface Przelewy24Options {
  merchantId: number;
  /** Defaults to `merchantId` when omitted. */
  posId?: number;
  crcKey: string;
  apiKey: string;
  /** Selects the sandbox or live API. Defaults to `live`. */
  mode?: Przelewy24Mode;
  /** Override the provider id (multiple Przelewy24 accounts in one app). */
  providerId?: string;
  /** Override the API base URL (tests). */
  apiUrl?: string;
  /** Defaults applied to every register call; overridable per order. */
  defaults?: Przelewy24Defaults;
}

export interface Przelewy24Defaults {
  channel?: number;
  /** P24-only limit in minutes for orders without a local expiresAt. */
  timeLimit?: number;
  language?: string;
  country?: string;
  encoding?: string;
  waitForResult?: boolean;
  regulationAccept?: boolean;
}

const DEFAULT_DEFAULTS: Required<Przelewy24Defaults> = {
  channel: 16,
  timeLimit: 15,
  language: "pl",
  country: "PL",
  encoding: "UTF-8",
  waitForResult: true,
  regulationAccept: false,
};

const supportedLanguages = new Set("bg cs de en es fr hr hu it nl pl pt se sk ro".split(" "));

const FIELD_LIMITS = {
  description: 1024,
  email: 50,
  client: 40,
  address: 80,
  zip: 10,
  city: 50,
  country: 2,
  phone: 12,
} as const;

interface RegisterResponse {
  data: { token: string };
  responseCode: 0;
}

interface VerifyResponse {
  data: { status: "success" };
  responseCode: 0;
}

type Przelewy24TransactionStatus = 0 | 1 | 2 | 3;

interface TransactionBySessionIdResponse {
  data: {
    amount: number;
    currency: string;
    orderId: number;
    paymentMethod?: number;
    sessionId: string;
    status: Przelewy24TransactionStatus;
  } & Record<string, unknown>;
  responseCode: 0;
}

interface RawNotification {
  merchantId: number;
  posId: number;
  sessionId: string;
  amount: number;
  originAmount: number;
  currency: string;
  orderId: number;
  methodId: number;
  statement: string;
  sign: string;
}

interface RawRefundNotification {
  merchantId: number;
  orderId: number;
  sessionId: string;
  refundsUuid: string;
  amount: number;
  currency: string;
  status: number;
  sign: string;
}

interface RefundResponseItem {
  orderId: number;
  sessionId: string;
  amount: number;
  description?: string;
  status: boolean;
  message?: string;
}

interface RefundResponse {
  data: RefundResponseItem[];
  responseCode: 0;
}

interface RefundInfoItem {
  batchId?: number;
  requestId?: string;
  date?: string;
  login?: string;
  description?: string;
  status: number;
  amount: number;
}

interface RefundInfoResponse {
  data: {
    orderId: number;
    sessionId: string;
    amount: number;
    currency: string;
    refunds: RefundInfoItem[];
  };
  responseCode: 0;
}

function trim(value: string | null | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, max);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJsonObject(body: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_WEBHOOK_INVALID, "Invalid JSON");
  }
  if (!isObject(parsed)) {
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_WEBHOOK_INVALID);
  }
  return parsed;
}

function integer(fields: Record<string, unknown>, key: string, min = 1): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_WEBHOOK_INVALID);
  return value;
}

function stringField(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (typeof value !== "string" || (!value && key !== "statement"))
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_WEBHOOK_INVALID);
  return value;
}

function parsePaymentNotificationPayload(fields: Record<string, unknown>): RawNotification {
  return {
    merchantId: integer(fields, "merchantId"),
    posId: integer(fields, "posId"),
    sessionId: stringField(fields, "sessionId"),
    amount: integer(fields, "amount"),
    originAmount: integer(fields, "originAmount"),
    currency: stringField(fields, "currency"),
    orderId: integer(fields, "orderId"),
    methodId: integer(fields, "methodId"),
    statement: stringField(fields, "statement"),
    sign: stringField(fields, "sign"),
  };
}

function parseRefundNotificationPayload(fields: Record<string, unknown>): RawRefundNotification {
  return {
    merchantId: integer(fields, "merchantId"),
    orderId: integer(fields, "orderId"),
    sessionId: stringField(fields, "sessionId"),
    refundsUuid: stringField(fields, "refundsUuid"),
    amount: integer(fields, "amount"),
    currency: stringField(fields, "currency"),
    status: integer(fields, "status", 0),
    sign: stringField(fields, "sign"),
  };
}

function validCallbackUrl(value: string) {
  if (!URL.canParse(value) || value.length > 250) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

function registrationTimeLimit(input: ProviderTransactionInput, defaultLimit: number): number {
  let minutes = input.providerOptions?.timeLimit ?? defaultLimit;
  if (input.expiresAt != null) {
    const remaining = input.expiresAt.getTime() - Date.now();
    if (remaining <= 0) throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_EXPIRED);
    minutes = Math.ceil(remaining / 60_000);
  }
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > 99)
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED,
      "P24 accepts a time limit of 0 to 99 minutes",
    );
  return minutes;
}

async function buildRegisterBody(
  options: Required<Pick<Przelewy24Options, "merchantId" | "crcKey">> & { posId: number },
  defaults: Required<Przelewy24Defaults>,
  input: ProviderTransactionInput,
): Promise<Record<string, unknown>> {
  const overrides = (input.providerOptions ?? {}) as Partial<Przelewy24Defaults> & {
    method?: number;
    transferLabel?: string;
  };
  const channel = overrides.channel ?? defaults.channel;
  const language = overrides.language ?? defaults.language;
  const country = overrides.country ?? defaults.country;
  const encoding = overrides.encoding ?? defaults.encoding;
  const waitForResult = overrides.waitForResult ?? defaults.waitForResult;
  const regulationAccept = overrides.regulationAccept ?? defaults.regulationAccept;

  if (
    !Number.isSafeInteger(channel) ||
    channel < 0 ||
    !supportedLanguages.has(language) ||
    !["UTF-8", "ISO-8859-2", "Windows-1250"].includes(encoding) ||
    !/^[A-Z]{2}$/.test(input.customer.address?.country ?? country) ||
    !input.description.trim() ||
    input.description.length > 1024 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customer.email) ||
    input.customer.email.length > 50 ||
    [input.statusUrl, input.returnUrl].some((url) => !validCallbackUrl(url)) ||
    (overrides.transferLabel !== undefined &&
      (typeof overrides.transferLabel !== "string" ||
        !/^[a-zA-Z0-9 \u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c\u0104\u0106\u0118\u0141\u0143\u00d3\u015a\u0179\u017b./\\:-]{1,20}$/u.test(
          overrides.transferLabel,
        ))) ||
    (overrides.method !== undefined &&
      (!Number.isSafeInteger(overrides.method) || overrides.method <= 0)) ||
    typeof waitForResult !== "boolean" ||
    typeof regulationAccept !== "boolean"
  ) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED,
      "Invalid P24 registration parameters",
    );
  }
  const cart = buildCart(input, String(options.merchantId));

  const customer = input.customer;
  const address = customer.address;

  return omitUndefined({
    merchantId: options.merchantId,
    posId: options.posId,
    sessionId: input.orderId,
    amount: input.amount,
    currency: input.currency,
    description: trim(input.description, FIELD_LIMITS.description),
    email: trim(customer.email, FIELD_LIMITS.email),
    client: trim(customer.name, FIELD_LIMITS.client),
    address: trim(address?.line1, FIELD_LIMITS.address),
    zip: trim(address?.postalCode, FIELD_LIMITS.zip),
    city: trim(address?.city, FIELD_LIMITS.city),
    country: trim(address?.country ?? country, FIELD_LIMITS.country),
    phone: trim(customer.phone ?? undefined, FIELD_LIMITS.phone),
    language,
    method: overrides.method,
    urlReturn: input.returnUrl,
    urlStatus: input.statusUrl,
    channel,
    waitForResult,
    regulationAccept,
    shipping: input.shipping?.amount ?? undefined,
    transferLabel: overrides.transferLabel,
    encoding,
    cart,
    sign: await registrationSign({
      sessionId: input.orderId,
      merchantId: options.merchantId,
      amount: input.amount,
      currency: input.currency,
      crcKey: options.crcKey,
    }),
  });
}

function buildCart(
  input: ProviderTransactionInput,
  sellerId: string,
): Array<Record<string, unknown>> {
  const items = input.items.map((item, i) => ({
    sellerId,
    number: item.id ?? String(i + 1),
    description: item.name,
    sellerCategory: "general",
    name: item.name,
    quantity: item.quantity,
    price: item.unitAmount,
  }));
  if (input.shipping) {
    items.push({
      sellerId,
      number: "shipping",
      description: input.shipping.label,
      sellerCategory: "shipping",
      name: input.shipping.label,
      quantity: 1,
      price: input.shipping.amount,
    });
  }
  return items;
}

function omitUndefined<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}

function mapTransactionStatus(
  input: ProviderSyncTransactionInput,
  transaction: TransactionBySessionIdResponse["data"],
): ProviderSyncTransactionResult {
  if (
    !transaction ||
    transaction.sessionId !== input.orderId ||
    transaction.amount !== input.amount ||
    transaction.currency !== input.currency
  ) {
    throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
  }
  if (transaction.status === 0) return { status: "pending" };
  if (
    !Number.isSafeInteger(transaction.orderId) ||
    transaction.orderId <= 0 ||
    (input.providerTransactionId && input.providerTransactionId !== String(transaction.orderId))
  ) {
    throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
  }
  const details = {
    amount: transaction.amount,
    currency: transaction.currency,
    providerTransactionId: String(transaction.orderId),
  };
  switch (transaction.status) {
    case 1:
      return { ...details, status: "requires_verification" };
    case 2:
      return { ...details, status: "paid" };
    case 3:
      return { ...details, status: "returned", error: "Przelewy24 returned payment" };
    default:
      throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
  }
}

export function createPrzelewy24Provider(
  options: Przelewy24Options,
  client: Przelewy24Client,
): PaymentProvider {
  const merchantId = options.merchantId;
  const posId = options.posId ?? options.merchantId;
  const crcKey = options.crcKey;
  const mode = options.mode ?? "live";
  const defaults = { ...DEFAULT_DEFAULTS, ...options.defaults };
  const id = options.providerId ?? "przelewy24";

  async function parsePaymentNotification(
    notification: RawNotification,
  ): Promise<NormalizedPaymentNotification> {
    if (notification.merchantId !== merchantId || notification.posId !== posId) {
      throw PolrError.from("UNAUTHORIZED", POLR_ERROR_CODES.PROVIDER_MERCHANT_MISMATCH);
    }

    const expected = await notificationSign({
      merchantId: notification.merchantId,
      posId: notification.posId,
      sessionId: notification.sessionId,
      amount: notification.amount,
      originAmount: notification.originAmount,
      currency: notification.currency,
      orderId: notification.orderId,
      methodId: notification.methodId,
      statement: notification.statement,
      crcKey,
    });
    if (!timingSafeEqualHex(notification.sign, expected)) {
      throw PolrError.from("UNAUTHORIZED", POLR_ERROR_CODES.PROVIDER_SIGNATURE_INVALID);
    }

    return {
      kind: "payment",
      providerEventId: JSON.stringify([
        "payment",
        notification.sessionId,
        notification.orderId,
        notification.originAmount,
        notification.amount,
        notification.currency,
      ]),
      originAmount: notification.originAmount,
      orderId: notification.sessionId,
      providerTransactionId: String(notification.orderId),
      amount: notification.amount,
      currency: notification.currency,
      providerMethodId: notification.methodId,
    };
  }

  async function parseRefundNotification(
    notification: RawRefundNotification,
  ): Promise<NormalizedRefundNotification> {
    if (notification.merchantId !== merchantId) {
      throw PolrError.from("UNAUTHORIZED", POLR_ERROR_CODES.PROVIDER_MERCHANT_MISMATCH);
    }

    const expected = await refundNotificationSign({
      orderId: notification.orderId,
      sessionId: notification.sessionId,
      refundsUuid: notification.refundsUuid,
      merchantId: notification.merchantId,
      amount: notification.amount,
      currency: notification.currency,
      status: notification.status,
      crcKey,
    });
    if (!timingSafeEqualHex(notification.sign, expected)) {
      throw PolrError.from("UNAUTHORIZED", POLR_ERROR_CODES.PROVIDER_SIGNATURE_INVALID);
    }

    if (notification.status !== 0 && notification.status !== 1)
      throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_WEBHOOK_INVALID);
    return {
      kind: "refund",
      providerEventId: `refund:${notification.orderId}:${notification.refundsUuid}:${notification.status}`,
      orderId: notification.sessionId,
      providerTransactionId: String(notification.orderId),
      refundId: notification.refundsUuid,
      amount: notification.amount,
      currency: notification.currency,
      status: notification.status === 0 ? "completed" : "rejected",
    };
  }

  return {
    id,
    name: "Przelewy24",

    accountId: `przelewy24:${mode}:${merchantId}:${posId}`,

    async createTransaction(input): Promise<ProviderTransactionResult> {
      const body = await buildRegisterBody({ merchantId, posId, crcKey }, defaults, input);
      body.timeLimit = registrationTimeLimit(input, defaults.timeLimit);
      const result = await client.fetch<RegisterResponse>("/transaction/register", {
        method: "POST",
        body,
      });
      const token = result.data?.token;
      if (typeof token !== "string" || !token.trim()) {
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_TRANSACTION_FAILED);
      }
      return {
        paymentUrl: client.trnRequestUrl(token),
        providerData: { token },
      };
    },

    async parseNotification({ body }): Promise<NormalizedNotification> {
      const parsed = parseJsonObject(body);
      if ("refundsUuid" in parsed || "requestId" in parsed) {
        return parseRefundNotification(parseRefundNotificationPayload(parsed));
      }
      return parsePaymentNotification(parsePaymentNotificationPayload(parsed));
    },

    async refund(input: ProviderRefundInput): Promise<ProviderRefundResult> {
      if (input.statusUrl !== undefined && !validCallbackUrl(input.statusUrl))
        throw PolrError.from(
          "BAD_REQUEST",
          POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED,
          "A public HTTP(S) refund callback URL is required",
        );
      const orderIdNumber = Number(input.providerTransactionId);
      if (!Number.isSafeInteger(orderIdNumber) || orderIdNumber <= 0) {
        throw PolrError.from(
          "BAD_REQUEST",
          POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED,
          `providerTransactionId is not numeric: ${input.providerTransactionId}`,
        );
      }

      const body = omitUndefined({
        requestId: input.refundId,
        refundsUuid: input.refundId,
        urlStatus: input.statusUrl,
        refunds: [
          omitUndefined({
            orderId: orderIdNumber,
            sessionId: input.orderId,
            amount: input.amount,
            description: trim(input.reason, 35),
          }),
        ],
      });

      const result = await client.fetch<RefundResponse>("/transaction/refund", {
        method: "POST",
        body,
      });
      const item = result?.data?.[0];
      if (
        result?.data?.length !== 1 ||
        !item ||
        item.orderId !== orderIdNumber ||
        item.sessionId !== input.orderId ||
        item.amount !== input.amount ||
        typeof item.status !== "boolean"
      ) {
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_REFUND_FAILED);
      }
      return { refundId: input.refundId, status: item.status ? "pending" : "rejected" };
    },

    async syncRefund(input: ProviderSyncRefundInput): Promise<ProviderSyncRefundResult> {
      const result = await client.fetch<RefundInfoResponse | null>(
        `/refund/by/orderId/${encodeURIComponent(input.providerTransactionId)}`,
        { notFoundOk: true },
      );

      if (result === null) return { status: "unknown" };
      if (
        !result.data ||
        result.data.sessionId !== input.orderId ||
        result.data.amount !== input.orderAmount ||
        !Number.isSafeInteger(result.data.orderId) ||
        result.data.orderId <= 0 ||
        String(result.data.orderId) !== input.providerTransactionId ||
        result.data.currency !== input.currency ||
        !Array.isArray(result.data.refunds)
      )
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_REFUND_FAILED);
      const matches = result.data.refunds.filter((entry) => entry.requestId === input.refundId);
      if (matches.length > 1)
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_REFUND_FAILED);
      const [match] = matches;
      if (!match) {
        return { status: "unknown" };
      }

      if (match.amount !== input.amount)
        throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_AMOUNT_MISMATCH);
      const providerData = { status: match.status };
      if (match.status === 1) {
        return { amount: match.amount, providerData, status: "completed" };
      }
      if (match.status === 4) {
        return { amount: match.amount, providerData, status: "rejected" };
      }
      if (match.status !== 2 && match.status !== 3)
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_REFUND_FAILED);
      return { providerData, status: "pending" };
    },

    async verifyTransaction(input: ProviderVerifyInput): Promise<void> {
      const orderIdNumber = Number(input.providerTransactionId);
      if (!Number.isSafeInteger(orderIdNumber) || orderIdNumber <= 0) {
        throw PolrError.from(
          "BAD_REQUEST",
          POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED,
          `providerTransactionId is not numeric: ${input.providerTransactionId}`,
        );
      }
      try {
        const result = await client.fetch<VerifyResponse>("/transaction/verify", {
          method: "PUT",
          body: {
            merchantId,
            posId,
            sessionId: input.orderId,
            amount: input.amount,
            currency: input.currency,
            orderId: orderIdNumber,
            sign: await verificationSign({
              sessionId: input.orderId,
              orderId: orderIdNumber,
              amount: input.amount,
              currency: input.currency,
              crcKey,
            }),
          },
        });
        if (result?.data?.status !== "success")
          throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED);
      } catch (error) {
        if (error instanceof PolrError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw PolrError.from("BAD_GATEWAY", POLR_ERROR_CODES.PROVIDER_VERIFY_FAILED, message);
      }
    },

    async syncTransaction(
      input: ProviderSyncTransactionInput,
    ): Promise<ProviderSyncTransactionResult> {
      const result = await client.fetch<TransactionBySessionIdResponse | null>(
        `/transaction/by/sessionId/${encodeURIComponent(input.orderId)}`,
        {
          notFoundOk: true,
        },
      );

      return result === null ? { status: "missing" } : mapTransactionStatus(input, result.data);
    },

    async check(): Promise<ProviderCheckResult> {
      try {
        // `/testAccess` returns `{data: true}` and has no `responseCode` field.
        const result = await client.fetch<{ data?: boolean }>("/testAccess", {
          skipResponseCode: true,
        });
        if (result?.data === true) {
          return { ok: true, mode };
        }
        return {
          ok: false,
          mode,
          error: "Unexpected /testAccess response",
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, mode, error: message };
      }
    },
  };
}

export function przelewy24(options: Przelewy24Options): PolrProviderConfig {
  if (options.mode !== undefined && options.mode !== "live" && options.mode !== "sandbox") {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_INVALID_CONFIG,
      "Unknown P24 environment",
    );
  }
  if (
    !Number.isSafeInteger(options.merchantId) ||
    options.merchantId <= 0 ||
    (options.posId !== undefined && (!Number.isSafeInteger(options.posId) || options.posId <= 0))
  ) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_INVALID_CONFIG,
      `przelewy24: merchantId must be a positive integer, got ${options.merchantId}`,
    );
  }
  if (
    typeof options.crcKey !== "string" ||
    !options.crcKey.trim() ||
    typeof options.apiKey !== "string" ||
    !options.apiKey.trim()
  ) {
    throw PolrError.from(
      "BAD_REQUEST",
      POLR_ERROR_CODES.PROVIDER_INVALID_CONFIG,
      "przelewy24: crcKey and apiKey are required",
    );
  }

  const id = options.providerId ?? "przelewy24";
  return {
    id,
    name: "Przelewy24",
    createAdapter() {
      const client = createPrzelewy24Client({
        posId: options.posId ?? options.merchantId,
        apiKey: options.apiKey,
        mode: options.mode,
        apiUrl: options.apiUrl,
      });
      return createPrzelewy24Provider(options, client);
    },
  };
}
