import { POLR_ERROR_CODES, PolrError } from "@polr-software/checkout";

export type Przelewy24Mode = "sandbox" | "live";

export interface Przelewy24ClientOptions {
  posId: number;
  apiKey: string;
  /** Selects the sandbox or live base URL. Defaults to `live`. */
  mode?: Przelewy24Mode;
  /** Override base URL (mainly for tests). */
  apiUrl?: string;
}

export interface Przelewy24Client {
  trnRequestUrl: (token: string) => string;
  fetch: <TResponse>(
    path: string,
    init?: {
      method?: "GET" | "POST" | "PUT";
      body?: unknown;
      notFoundOk?: boolean;
      /** Skip the `responseCode === 0` check (e.g. `/testAccess` returns `{data:true}`). */
      skipResponseCode?: boolean;
    },
  ) => Promise<TResponse>;
}

const SANDBOX_BASE = "https://sandbox.przelewy24.pl";
const LIVE_BASE = "https://secure.przelewy24.pl";

function modeBase(mode: Przelewy24Mode): string {
  return mode === "sandbox" ? SANDBOX_BASE : LIVE_BASE;
}

interface Przelewy24ApiError {
  responseCode?: number;
  error?: unknown;
  code?: number;
  data?: unknown;
}

function base64Encode(value: string): string {
  if (typeof btoa !== "function") {
    throw new Error("btoa is not available in this runtime");
  }

  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function createPrzelewy24Client(options: Przelewy24ClientOptions): Przelewy24Client {
  const mode = options.mode ?? "live";
  const base = options.apiUrl?.replace(/\/+$/, "") ?? `${modeBase(mode)}/api/v1`;
  const trnBase = options.apiUrl
    ? new URL("/trnRequest", options.apiUrl).toString().replace(/\/+$/, "")
    : `${modeBase(mode)}/trnRequest`;

  const auth = `Basic ${base64Encode(`${options.posId}:${options.apiKey}`)}`;

  return {
    trnRequestUrl: (token) => `${trnBase}/${encodeURIComponent(token)}`,
    async fetch<TResponse>(
      path: string,
      init: {
        method?: "GET" | "POST" | "PUT";
        body?: unknown;
        notFoundOk?: boolean;
        skipResponseCode?: boolean;
      } = {},
    ): Promise<TResponse> {
      const response = await fetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: auth,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw PolrError.from(
          "BAD_GATEWAY",
          POLR_ERROR_CODES.PROVIDER_TRANSACTION_FAILED,
          "Unexpected P24 redirect",
        );
      }
      const text = await response.text();
      let data: unknown;
      try {
        data = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        throw PolrError.from(
          "BAD_GATEWAY",
          POLR_ERROR_CODES.PROVIDER_TRANSACTION_FAILED,
          `Przelewy24 returned non-JSON response (${response.status})`,
        );
      }

      const envelope = data as Przelewy24ApiError | null;
      if (
        response.status === 404 &&
        init.notFoundOk &&
        typeof envelope?.error === "string" &&
        envelope.responseCode === 0 &&
        envelope.error === "Transaction not found"
      ) {
        return null as TResponse;
      }
      if (
        path === "/transaction/refund" &&
        response.status === 409 &&
        envelope?.code === 409 &&
        Array.isArray(envelope.error)
      ) {
        return { data: envelope.error } as TResponse;
      }
      if (!response.ok || (!init.skipResponseCode && envelope?.responseCode !== 0)) {
        const submission = path === "/transaction/register" || path === "/transaction/refund";
        const denied =
          submission &&
          response.status === 401 &&
          (envelope?.code === 401 || envelope?.responseCode === 401);
        const invalid =
          response.status === 400 &&
          envelope?.code === 400 &&
          ((path === "/transaction/register" && envelope.error === "Invalid input data") ||
            (path === "/transaction/refund" && envelope.error === "Invalid input parameters"));
        throw PolrError.from(
          denied || invalid ? "BAD_REQUEST" : "BAD_GATEWAY",
          denied || invalid
            ? POLR_ERROR_CODES.PROVIDER_REQUEST_REJECTED
            : POLR_ERROR_CODES.PROVIDER_TRANSACTION_FAILED,
          `Przelewy24 ${path} returned HTTP ${response.status} (P24 ${envelope?.code ?? envelope?.responseCode ?? "unknown"})`,
        );
      }

      return data as TResponse;
    },
  };
}
