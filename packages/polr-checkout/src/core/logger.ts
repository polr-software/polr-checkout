import type { PolrLogger, PolrLoggingOptions } from "../types/options";

const levels = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
} as const;

type LogLevel = keyof typeof levels;

function isEnabled(current: LogLevel, target: LogLevel): boolean {
  return levels[current] >= levels[target] && current !== "silent";
}

function format(first: unknown, second?: string, rest: unknown[] = []): unknown[] {
  if (typeof second === "string") {
    return [second, first, ...rest];
  }
  return [first, ...rest].filter((entry) => entry !== undefined);
}

function createConsoleLogger(level: LogLevel): Required<PolrLogger> {
  return {
    debug: (...args) => {
      if (isEnabled(level, "debug"))
        console.debug(...format(args[0], args[1] as string, args.slice(2)));
    },
    error: (...args) => {
      if (isEnabled(level, "error"))
        console.error(...format(args[0], args[1] as string, args.slice(2)));
    },
    info: (...args) => {
      if (isEnabled(level, "info"))
        console.info(...format(args[0], args[1] as string, args.slice(2)));
    },
    trace: (...args) => {
      if (isEnabled(level, "trace"))
        console.debug(...format(args[0], args[1] as string, args.slice(2)));
    },
    warn: (...args) => {
      if (isEnabled(level, "warn"))
        console.warn(...format(args[0], args[1] as string, args.slice(2)));
    },
  };
}

export function createPolrLogger(logging?: PolrLoggingOptions): Required<PolrLogger> {
  const logger = logging?.logger;
  const fallback = createConsoleLogger(logging?.level ?? "info");
  return {
    debug: logger?.debug ?? fallback.debug,
    error: logger?.error ?? fallback.error,
    info: logger?.info ?? fallback.info,
    trace: logger?.trace ?? fallback.trace,
    warn: logger?.warn ?? fallback.warn,
  };
}
