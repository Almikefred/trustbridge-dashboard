# Sentry Error Tracking

TrustBridge Dashboard integrates Sentry for runtime error monitoring across the
Next.js API layer and server components. The integration is **opt-in**: the
application functions correctly without Sentry configured — every helper
degrades to a silent no-op — so local development and CI never require a DSN.

---

## Table of contents

- [How it works](#how-it-works)
- [Setup](#setup)
- [Environment variables](#environment-variables)
- [Using the helpers](#using-the-helpers)
- [Redaction](#redaction)
- [Instrumented routes](#instrumented-routes)
- [Source maps (optional)](#source-maps-optional)
- [Testing](#testing)
- [FAQ](#faq)

---

## How it works

All Sentry calls are centralised in **`src/lib/sentry.ts`**. Application code
always imports from there, never directly from `@sentry/nextjs`, so the SDK
surface area is contained to a single file.

At startup `src/lib/sentry.ts` checks for `NEXT_PUBLIC_SENTRY_DSN`:

| DSN present | `@sentry/nextjs` installed | Behaviour |
|-------------|----------------------------|-----------|
| ✅           | ✅                          | Real Sentry events sent |
| ✅           | ❌                          | Graceful no-op (install the SDK) |
| ❌           | —                           | Silent no-op (development / CI) |

`getSentryClient()` lazily resolves `@sentry/nextjs` and returns a no-op client
whenever the SDK cannot be resolved or `NEXT_PUBLIC_SENTRY_DSN` is missing or
empty. The no-op client's `captureException` never throws, so a reporting
failure can never turn a handled error into a 500.

---

## Setup

### 1. Install the SDK

```bash
npm install @sentry/nextjs
```

### 2. Create Sentry project config files

Run the Sentry wizard (recommended) or create the files manually:

```bash
npx @sentry/wizard@latest -i nextjs
```

The wizard creates:
- `sentry.client.config.ts` — browser-side initialisation
- `sentry.server.config.ts` — Node.js server initialisation
- `sentry.edge.config.ts` — Edge runtime initialisation

Minimal `sentry.server.config.ts`:

```ts
import * as Sentry from "@sentry/nextjs";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_APP_ENV ?? "development",
  tracesSampleRate: 0.1,
  // Mask PII before events leave the server
  beforeSend(event) {
    // Strip access tokens / stellar addresses from breadcrumbs if needed
    return event;
  },
});
```

### 3. Configure `next.config.mjs`

```js
import { withSentryConfig } from "@sentry/nextjs";

export default withSentryConfig(nextConfig, {
  org: "your-sentry-org",
  project: "trustbridge-dashboard",
  silent: true,
  widenClientFileUpload: true,
  hideSourceMaps: true,
  disableLogger: true,
});
```

### 4. Set environment variables

```bash
# .env.local
NEXT_PUBLIC_SENTRY_DSN=https://<key>@<org>.ingest.sentry.io/<project-id>
SENTRY_AUTH_TOKEN=<token-for-source-map-uploads>   # CI only
```

---

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `NEXT_PUBLIC_SENTRY_DSN` | Optional | Sentry DSN. No-op when absent or empty. |
| `SENTRY_AUTH_TOKEN` | CI/CD only | Token for uploading source maps during build. |
| `NEXT_PUBLIC_APP_ENV` | Optional | Sets the Sentry `environment` tag (`production`, `staging`, etc.). Defaults to `"development"`. |

---

## Using the helpers

Import from `@/lib/sentry` in server-side code:

```ts
import {
  captureException,
  captureMessage,
  captureExceptionWithScope,
  setSentryUser,
  flushSentry,
  isSentryEnabled,
} from "@/lib/sentry";
```

### `captureException(error, context?)`

Report an unhandled exception. Preferred for `catch` blocks:

```ts
try {
  await riskyOperation();
} catch (err) {
  captureException(err, { route: "/api/contributors", userId: session.user.id });
  return NextResponse.json({ error: "Internal error" }, { status: 500 });
}
```

### `captureMessage(message, level?)`

Send an informational message (not an exception):

```ts
captureMessage("CSV export requested with stale data", "warning");
```

Level defaults to `"info"`. Valid values: `"debug" | "info" | "warning" | "error" | "fatal"`.

### `captureExceptionWithScope(error, user, tags, level?)`

Capture with rich metadata without polluting other concurrent events:

```ts
captureExceptionWithScope(
  err,
  { id: session.user.id, username: session.user.githubUsername },
  { route: "/api/register", network: "mainnet" },
  "error"
);
```

### `setSentryUser(user | null)`

Attach user identity to all subsequent events in the current scope. Call on
sign-in; pass `null` on sign-out:

```ts
// In NextAuth callbacks:
setSentryUser({ id: userId, username: githubUsername });
```

### `flushSentry(timeoutMs?)`

Ensure pending events are sent before a serverless function terminates. Default
timeout is 2 seconds:

```ts
// At the end of a background task:
await flushSentry(2000);
```

### `isSentryEnabled()`

Conditional logging helper — avoids noise in development:

```ts
if (isSentryEnabled()) {
  console.info("Sentry event sent:", eventId);
}
```

---

## Redaction

**Every payload is redacted before it leaves the process.** `captureException`,
`captureMessage`, and `captureExceptionWithScope` scrub their arguments as the
last step before handing them to the SDK. This is done at the single choke
point in [`src/lib/sentry.ts`](../src/lib/sentry.ts) rather than at each call
site, because a call site that forgets is exactly how a contributor's wallet
address ends up on a third-party service.

Call sites therefore do **not** need to pre-scrub anything, and should not try
to — passing the raw error is correct.

### What is removed

| Pattern | Replaced with | Why |
|---|---|---|
| Stellar secret seeds (`S…`, 56-char base32) | `[redacted:stellar-secret]` | Full account control |
| Stellar public addresses (`G…`, 56-char base32) | `[redacted:stellar-address]` | Links a GitHub identity to an on-chain balance |
| GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`) | `[redacted:github-token]` | Account takeover |
| Credentials inside connection strings (`scheme://user:pass@host`) | `scheme://[redacted:credentials]@host` | `DATABASE_URL` leaks via driver errors |
| `Bearer` / `token` header values | `[redacted:token]` | Session and API credentials |
| Email addresses | `[redacted:email]` | Personal data |

Host names, ports, database names, status codes, timings, and ordinary
diagnostic text are deliberately **kept** — they are the part that makes an
event worth having.

Additionally, any context key named `accessToken`, `refreshToken`,
`authorization`, `cookie`, `password`, `secret`, `token`, `apiKey`,
`sessionToken`, or `tokenEncryptionKey` (case-insensitive, with or without
underscores) has its value dropped wholesale, whatever the value looks like.

### What is deliberately kept

`captureExceptionWithScope` passes `user.id` and `user.username` through
unredacted. These are the two identifiers Sentry's user model is built around,
and without them an event cannot be tied to a report. Do not put an email or a
Stellar address in either field.

### Traversal safety

Context objects are walked recursively to a depth of 6, after which the value
becomes `[redacted:max-depth]`. `Error` instances are **cloned**, not mutated,
so a handler that reports an error and then logs or rethrows it still has the
original message. Cyclic objects are safe.

Redaction never throws: a reporting path that can crash the request it was
meant to observe is worse than no reporting at all.

---

## Instrumented routes

### Wired today

| Route | Instrumented at | Context sent |
|-------|----------------|--------------|
| `POST /api/check` | Outer `catch` | `route`, `method` |
| `POST /api/register` | Outer `catch` | `route`, `method`, `userId` |
| `POST /api/register` | Soroban mirror `catch` (fire-and-forget) | `route`, `method`, `operation`, `registrationId` |
| `GET /api/contributors` | Wraps the read | `route`, `method`, `readinessFilter` |
| `POST /api/contributors` | Wraps the batch recheck | `route`, `method`, `operation`, `actorId` |

These five were picked because each one previously discarded its error
entirely: `/api/check` and `/api/register` had bare `catch {}` blocks that
returned a generic 500 with no record of the 

/* … truncated 3587 chars — edit only what you need near the top … */
