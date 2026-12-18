/**
 * Sentry error tracking integration for TrustBridge Dashboard.
 *
 * This module provides a thin wrapper around Sentry so that:
 *  1. The real `@sentry/nextjs` package can be wired in at deploy time by
 *     setting `NEXT_PUBLIC_SENTRY_DSN` (and optionally `SENTRY_AUTH_TOKEN`
 *     for source-map uploads).
 *  2. Without a DSN the module degrades gracefully — every helper is a no-op —
 *     so local development and CI tests work without installing the SDK.
 *  3. Application code always imports from `@/lib/sentry`, never directly from
 *     `@sentry/nextjs`, keeping the surface area of the Sentry dependency to a
 *     single file.
 *
 * @see docs/SENTRY.md for setup, environment variables, and testing guidance.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SentryScope {
  setTag(key: string, value: string): void;
  setUser(user: { id?: string; username?: string } | null): void;
  setExtra(key: string, value: unknown): void;
  setLevel(level: SentryLevel): void;
}

export type SentryLevel = "debug" | "info" | "warning" | "error" | "fatal";

export interface SentryClient {
  captureException(error: unknown, context?: Record<string, unknown>): string;
  captureMessage(message: string, level?: SentryLevel): string;
  withScope(callback: (scope: SentryScope) => void): void;
  setUser(user: { id?: string; username?: string } | null): void;
  flush(timeout?: number): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * Patterns scrubbed from every string that reaches Sentry.
 *
 * Ordering matters: the more specific GitHub token patterns run before the
 * generic long-hex rule so a `ghp_…` token is labelled as a token rather than
 * as an anonymous secret.
 *
 * These are deliberately conservative. Over-redacting a stack frame costs a
 * little debuggability; under-redacting ships a contributor's wallet address
 * or a maintainer's GitHub token to a third-party service, which is the thing
 * this project cannot take back.
 */
const REDACTION_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // GitHub fine-grained PATs: github_pat_<22>_<59>
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: "[redacted:github-token]" },
  // Classic/OAuth/app tokens: ghp_, gho_, ghu_, ghs_, ghr_
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: "[redacted:github-token]" },
  // Stellar public keys (G…) and secret seeds (S…). Both are 56-char base32.
  // Secrets must never appear anywhere; public G-addresses are personal data
  // that ties a GitHub identity to an on-chain balance, so they go too.
  { pattern: /\bS[A-Z2-7]{55}\b/g, replacement: "[redacted:stellar-secret]" },
  { pattern: /\bG[A-Z2-7]{55}\b/g, replacement: "[redacted:stellar-address]" },
  // Postgres/other connection strings carrying inline credentials.
  { pattern: /\b([a-z][a-z0-9+.-]*):\/\/[^\s:/@]+:[^\s@]+@/gi, replacement: "$1://[redacted:credentials]@" },
  // Authorization header values.
  { pattern: /\b(bearer|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "$1 [redacted:token]" },
  // Email addresses.
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "[redacted:email]" },
];

/** Context keys whose value is dropped wholesale, whatever it looks like. */
const SENSITIVE_KEYS = new Set([
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "authorization",
  "cookie",
  "password",
  "secret",
  "token",
  "apikey",
  "api_key",
  "sessiontoken",
  "session_token",
  "tokenencryptionkey",
  "token_encryption_key",
]);

/** Depth cap, so a cyclic or pathological object can't hang the reporter. */
const MAX_REDACT_DEPTH = 6;

/**
 * Scrub secrets and personal data out of a single string.
 *
 * Exported for tests and for callers that build their own message strings.
 */
export function redactString(input: string): string {
  let output = input;
  for (const { pattern, replacement } of REDACTION_RULES) {
    // Rules are module-level and therefore stateful with the /g flag; reset
    // lastIndex so a previous call can't cause a missed match.
    pattern.lastIndex = 0;
    output = output.replace(pattern, replacement);
  }
  return output;
}

/**
 * Recursively redact an arbitrary value: strings are scrubbed, objects are
 * walked, and any key in {@link SENSITIVE_KEYS} is dropped entirely.
 *
 * Errors are converted to a plain object rather than mutated, so the caller's
 * own error instance is never modified by the act of reporting it.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) return "[redacted:max-depth]";
  if (typeof value === "string") return redactString(value);
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return "[function]";

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
    };
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, depth + 1));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = redactValue(entry, depth + 1);
    }
    return out;
  }

  return "[redacted:unserializable]";
}

/**
 * Redact a context bag before it is attached to a Sentry event.
 * Returns `undefined` for an absent context so callers can pass it straight
 * through to the SDK.
 */
export function redactContext(
  context?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!context) return undefined;
  return redactValue(context, 0) as Record<string, unknown>;
}

/**
 * Redact an exception before reporting.
 *
 * `Error` instances are cloned — same `name`, scrubbed `message` and `stack` —
 * rather than edited in place, because the caller usually goes on to log or
 * rethrow the original. Non-Error values are scrubbed as plain values.
 */
export function redactException(error: unknown): unknown {
  if (error instanceof Error) {
    const clone = new Error(redactString(error.message));
    clone.name = error.name;
    clone.stack = error.stack ? redactString(error.stack) : undefined;
    return clone;
  }
  return redactValue(error, 0);
}

// ---------------------------------------------------------------------------
// No-op stub (used when NEXT_PUBLIC_SENTRY_DSN is absent)
// ---------------------------------------------------------------------------

const noop = (): void => undefined;

const noopScope: SentryScope = {
  setTag: noop,
  setUser: noop,
  setExtra: noop,
  setLevel: noop,
};

const noopClient: SentryClient = {
  captureException: () => "",
  captureMessage: () => "",
  withScope: (cb) => cb(noopScope),
  setUser: noop,
  flush: async () => true,
};

// ---------------------------------------------------------------------------
// Client resolution
// ---------------------------------------------------------------------------

/**
 * Returns the resolved Sentry client.
 *
 * When `NEXT_PUBLIC_SENTRY_DSN` is set the real `@sentry/nextjs` package is
 * used; otherwise the no-op stub is returned so callers never need to null-
 * check the result.
 *
 * The dynamic `require()` is intentional: it allows the package to be an
 * optional peer dependency (not listed in `dependencies`) so that teams that
 * don't want Sentry can simply omit the DSN without an install step. If the
 * package is missing or fails to load, we fall back to the no-op client so
 * error reporting can never crash a request handler.
 */
export function getSentryClient(): SentryClient {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  if (!dsn) return noopClient;

  let sdk: typeof import("@sentry/nextjs");
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require("@sentry/nextjs");
  } catch {
    return noopClient;
  }

  try {
    if (typeof sdk.init === "function") {
      sdk.init({ dsn });
    }
  } catch {
    return noopClient;
  }

  return {
    captureException(error, context) {
      try {
        const redacted = redactException(error);
        const redactedContext = redactContext(context);
        return sdk.captureException(redacted, redactedContext ? { extra: redactedContext } : undefined);
      } catch {
        return "";
      }
    },
    captureMessage(message, level) {
      try {
        return sdk.captureMessage(redactString(message), level);
      } catch {
        return "";
      }
    },
    withScope(callback) {
      try {
        sdk.withScope((scope) => callback(scope as unknown as SentryScope));
      } catch {
        // Never let scope setup throw into request handlers.
      }
    },
    setUser(user) {
      try {
        sdk.setUser(user);
      } catch {
        // Swallow — reporting must not break the request.
      }
    },
    async flush(timeout) {
      try {
        return await sdk.flush(timeout);
      } catch {
        return false;
      }
    },
  };
}
