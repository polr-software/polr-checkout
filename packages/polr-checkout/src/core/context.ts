import { PolrError, POLR_ERROR_CODES } from "./errors";
import type { PolrStore } from "../database/store";
import type { PaymentProvider } from "../providers/provider";
import type { PolrLogger, PolrOptions } from "../types/options";
import { createPolrLogger } from "./logger";
import { assertValidPolrOptions } from "./validation";

export interface PolrContext {
  options: PolrOptions;
  webhookPath: string;
  statusUrl: string;
  appUrl?: string;
  ensureAccount(): Promise<void>;
  store: PolrStore;
  provider: PaymentProvider;
  defaultCurrency: string;
  minOrderAmount: number;
  logger: Required<PolrLogger>;
}

export function createContext(options: PolrOptions): PolrContext {
  assertValidPolrOptions(options);

  const store = options.database.store;
  const provider = options.provider.createAdapter();
  if (provider.id !== options.provider.id)
    throw PolrError.from("BAD_REQUEST", POLR_ERROR_CODES.PROVIDER_ID_MISMATCH);
  const basePath = (options.basePath ?? "/polr").replace(/\/+$/, "");
  const appUrl = options.appUrl ? options.appUrl.replace(/\/+$/, "") : undefined;
  const defaultCurrency = options.currency ?? "PLN";
  const minOrderAmount = options.minOrderAmount ?? 0;

  let binding: Promise<void> | undefined;
  const webhookPath = basePath + "/webhook/" + provider.id;
  return {
    options,
    webhookPath,
    statusUrl: appUrl ? new URL(webhookPath, appUrl).href : webhookPath,
    appUrl,
    ensureAccount() {
      if (!provider.accountId) return Promise.resolve();
      return (binding ??= store
        .bindProviderAccount(provider.id, provider.accountId)
        .catch((error: unknown) => {
          binding = undefined;
          throw error;
        }));
    },
    store,
    provider,
    defaultCurrency,
    minOrderAmount,
    logger: createPolrLogger(options.logging),
  };
}
