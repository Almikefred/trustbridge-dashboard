# Architecture

This document describes how **TrustBridge Dashboard** is designed. For setup instructions see [SETUP.md](./SETUP.md). For directory layout see [PROJECT_STRUCTURE.md](./PROJECT_STRUCTURE.md).

← Back to [README](../README.md)

---

## Overview

TrustBridge Dashboard is a **Next.js 14 App Router** application that solves contributor payout coordination on Stellar:

```
GitHub Identity  ──►  Registration DB  ──►  Horizon Validation  ──►  Wave CSV Export
     (OAuth)            (Prisma/PG)         (stellar-sdk)            (Maintainers)
```

### Core responsibilities

1. **Identity binding** — Map `github_username` → `stellar_address` after GitHub OAuth
2. **Readiness validation** — Query Horizon for funding, USDC trustline, XLM balance
3. **Maintainer operations** — Aggregate view, filters, batch re-check, CSV export

---

## System diagram

```mermaid
flowchart TB
  subgraph Client["Browser"]
    LP[Landing Page]
    REG[Register Page]
    DASH[Dashboard Page]
  end

  subgraph NextJS["Next.js App Router"]
    MW[Middleware]
    API_AUTH["/api/auth"]
    API_CHECK["/api/check"]
    API_REG["/api/register"]
    API_CONT["/api/contributors"]
  end

  subgraph External["External Services"]
    GH[GitHub OAuth API]
    HZ[Stellar Horizon]
  end

  subgraph Data["Data Layer"]
    PG[(PostgreSQL)]
  end

  LP --> API_CONT
  REG --> MW
  DASH --> MW
  MW --> API_AUTH
  REG --> API_CHECK
  REG --> API_REG
  DASH --> API_CONT
  API_AUTH --> GH
  API_CHECK --> HZ
  API_REG --> PG
  API_REG --> HZ
  API_CONT --> PG
  API_CONT --> HZ
```

---

## Authentication & authorization

### GitHub OAuth (NextAuth.js)

- Provider: GitHub with scopes `read:user`, `user:email`, `read:org`
- Session strategy: **JWT** (no server-side session table required at runtime)
- On sign-in, user record is upserted in PostgreSQL with `githubId`, `githubUsername`, and `accessToken`
- The GitHub access token is **encrypted at rest** (AES-256-GCM, `TOKEN_ENCRYPTION_KEY`) before being written — see [`src/lib/token-crypto.ts`](../src/lib/token-crypto.ts) — and every encrypt/decrypt attempt is recorded in `TokenAuditLog` via [`src/lib/token-audit.ts`](../src/lib/token-audit.ts)
- The raw access token is **never** placed on the JWT or session object, so it is never sent to the browser; server code that needs it calls `getDecryptedGithubAccessToken(userId)` in `src/lib/auth.ts`

### GitHub username canonicalization (Action parity)

Public username lookups share one canonicalization rule with the
`trustbridge-action` repository's CODEOWNERS/allowlist matcher
(`normalizeOwnerHandle` in `src/codeowners.ts` of that repo):

1. Trim leading/trailing whitespace.
2. Lowercase the result.
3. Strip **exactly one** leading `@` (so `@@alice` is invalid).
4. Require `/^[a-z0-9_-]{1,39}$/`.

`canonicalizeGithubUsername()` in [`src/lib/github-username.ts`](../src/lib/github-username.ts)
returns `null` for anything else, and both `GET /api/profile/[username]` and
`GET /api/badge/[username]` use it before querying
`prisma.user.findFirst({ where: { githubUsername: { equals: canonical, mode: "insensitive" } } })`.
Invalid, private, missing, and soft-deleted profiles all keep the same `404`
response so usernames cannot be enumerated. `signBadge()`, `verifyBadgeSignature()`,
and `generateBadgeUrl()` canonicalize the same way, so a signature created for
`Alice`, `@Alice`, or ` alice ` is interchangeable.

**No extra Unicode normalization is performed.** There is deliberately no NFKC
normalization, confusable/homoglyph folding, or locale-specific case mapping
beyond `String.toLowerCase()` followed by the ASCII-only regex. Non-ASCII
logins (for example Cyrillic `аlice` or full-width `ＡＬＩＣＥ`) are rejected;
they are never folded into an ASCII login by this codebase.

### Route protection (`src/middleware.ts`)

| Route | Requirement |
|-------|-------------|
| `/register` | Authenticated GitHub user |
| `/dashboard` | Authenticated + member of `GITHUB_MAINTAINER_ORG` (+ `GITHUB_MAINTAINER_TEAM`, if configured) |

Maintainer check flow (two-tier: org, then optionally team):

1. After GitHub OAuth, the JWT callback calls `GET https://api.github.com/user/orgs` and compares org logins against `GITHUB_MAINTAINER_ORG`.
2. If `GITHUB_MAINTAINER_TEAM` is set and the org check passed, it additionally calls `GET /orgs/{org}/teams/{team_slug}/memberships/{username}` and requires an `active` membership state. `GITHUB_MAINTAINER_TEAM` is optional — when unset, step 2 is skipped entirely and the org check alone determines maintainer status, matching prior behavior.
3. Sets `session.user.isMaintainer` boolean from the result.

**`maintainerOrgId` on session and JWT.** In addition to `isMaintainer`, the JWT callback now stores the resolved org identifier in `token.maintainerOrgId` (sourced from `GITHUB_MAINTAINER_ORG`). This value is copied to `session.user.maintainerOrgId` by the session callback so that every server component and API route can read the org scope from a **typed** field rather than reading an environment variable directly or casting to an unsafe default string.

- When `GITHUB_MAINTAINER_ORG` is set, `maintainerOrgId` carries its value.
- When the env var is absent (single-tenant / no-org deployments), `maintainerOrgId` defaults to `"default"` — a stable, predictable string that Prisma queries and audit log helpers can filter on without null-checking.
- `getMaintainerOrgId(session)` in `src/lib/api-auth.ts` is the canonical helper for reading this value in API routes; it falls back to `"default"` for sessions that were created before the field was introduced.

**Fail closed on API errors.** Both checks treat a non-`ok` response (including `403`/`429` rate limiting) or a network failure as "not a member" rather than throwing — a GitHub outage degrades to non-maintainer access, never a crashed sign-in.

**Audit trail.** A user who passes the org check but fails the team check is recorded via `recordAuditLog` (`src/lib/audit.ts`) with action `maintainer_access_denied_team` and `{ team }` metadata, so maintainers can review near-misses through `/api/audit`. Successful checks are not logged individually to avoid noise.

Non-maintainers hitting `/dashboard` are redirected to `/register?error=maintainer`.

### Multi-org support and the org-switcher

When `ALLOWED_MAINTAINER_ORGS` lists more than one org (comma-separated), the
JWT callback calls `resolveAvailableOrgs()` at sign-in to find which of those
orgs the user actually belongs to. The full list is baked into the token as
`availableOrgs` and the first matched org becomes the initial `maintainerOrgId`.

**Switching orgs without re-logging in:**

1. The `OrgSwitcher` component (`src/components/OrgSwitcher.tsx`) renders in
   the header only for maintainers with `availableOrgs.length > 1`.
2. The user picks a different org. The component POSTs to
   `POST /api/auth/switch-org` which validates the requested org is in the
   session's `availableOrgs` list and records an `org_switched` audit log entry.
3. The client calls NextAuth's `update({ maintainerOrgId })` to refresh the
   session cookie without a full re-login.
4. The page hard-navigates to `/dashboard` so server-side RLS picks up the new
   `app.maintainer_org_id` setting.

**Tenant isolation.** PostgreSQL RLS enforces row-level isolation via
`current_setting('app.maintainer_org_id', true)` — switching org changes which
rows the Prisma queries return. A maintainer can only switch to orgs present in
their JWT-baked `availableOrgs`; any other value returns 403 with an audit log
entry (`org_switch_denied`).

**Single-org deployments** are unaffected: if `ALLOWED_MAINTAINER_ORGS`
resolves to one org the switcher is hidden and nothing changes.

### Read-only GraphQL (`POST /api/graphql`)

The endpoint exposes two query fields:

- `stats` returns the same aggregate `totalContributors`, `readyCount`, and
  `readyPercent` data as `GET /api/stats`; it remains publicly readable.
- `contributors(first, after)` returns a cursor-paginated `nodes` page,
  `hasMore`, and `nextCursor`. It requires the same maintainer session as
  `GET /api/contributors/paginated`. `first` defaults to 25 and is limited to
  1–100. An undecodable `after` cursor fails with GraphQL error
  `extensions.code = "INVALID_CURSOR"` (same contract as the REST route) — it
  never silently restarts at page 0.

### Cursor pagination error contract (#658)

`GET /api/contributors/paginated` validates `cursor` before touching the
database. Malformed cursors return **400** with
`{ error, code: "INVALID_CURSOR", message, remediation }` from
`src/lib/cursor-pagination.ts` (`buildInvalidCursorError()`). Omitted or empty
cursors still mean “first page”. Client hook `useInfiniteContributors` surfaces
the remediation text instead of looping. See
[LOGGING_AND_PAGINATION.md](./LOGGING_AND_PAGINATION.md#invalid-cursor-error-contract-issue-658).

### Ban / unban race safety (#660)

`banContributor` / `unbanContributor` run their dual-surface writes
(`User` flags + `BannedContributor`) inside one `prisma.$transaction`. Audit
rows (`contributor.banned` / `contributor.unbanned`) are written only after a
successful commit. Self-ban and self-unban are rejected with HTTP 403 and
`code` `SELF_BAN_FORBIDDEN` / `SELF_UNBAN_FORBIDDEN`. Details:
[MAINTAINER_WORKFLOW.md](./MAINTAINER_WORKFLOW.md#race-safety-and-self-moderation-issue-660).

### Feature-flag percentage rollouts (#661)

Optional sticky percentage rollouts via `FEATURE_FLAG_<KEY>_ROLLOUT_PERCENT`
use FNV-1a bucketing (`rolloutBucket` / `isFeatureEnabledForSubject` in
`src/lib/feature-flags.ts`). `GET`/`POST /api/settings/feature-flags` both
require a maintainer session; `POST` also enforces same-origin CSRF. See
[FEATURE_FLAGS.md](./FEATURE_FLAGS.md#percentage-rollouts-sticky-bucketing-issue-661).

The schema is intentionally allow-listed and read-only. It exposes no user
tokens, wallet-proof data, or Horizon debug payloads, and it defines no
mutation or subscription operation. Production requests cannot use schema
introspection.

Requests are JSON POST bodies with a `query` string and optional `variables`.
The endpoint rejects bodies over 16 KiB, queries deeper than 5 fields, queries
with more than 100 selected fields, and queries with a weighted cost over
2,500. The analyzer charges each selected field at the current multiplier; a
`contributors(first: N)` selection multiplies every field in its selection set
by `N` (25 when `first` is omitted). For example, the query
`contributors(first: 10) { nodes { githubUsername readiness } hasMore }`
costs 41: one for `contributors`,
10 each for `nodes`, `hasMore`, `githubUsername`, and `readiness`. Aliased
selections are charged separately. The `first` value must be an integer from 1
through 100, and a query that exceeds any bound returns HTTP 400 before
resolvers run. A page-size variable with the wrong GraphQL type is rejected
before cost calculation rather than being coerced into an unintended limit.
Requests are also limited to 120 per minute per client IP, matching the public
stats REST endpoint.

Example:

```graphql
query ContributorRead($first: Int!, $after: String) {
  stats {
    totalContributors
    readyCount
    readyPercent
  }
  contributors(first: $first, after: $after) {
    nodes {
      githubUsername
      stellarAddress
      readiness
    }
    hasMore
    nextCursor
  }
}
```

---

## Data model

See `prisma/schema.prisma`.

### PostgreSQL tenant isolation

All persisted models include `maintainerOrgId`. The migration
`20260828000000_add_maintainer_org_rls` enables and forces RLS with a policy
that compares this column to `current_setting('app.maintainer_org_id', true)`.
The runtime Prisma role must receive that setting through its connection URL;
an unset setting returns no rows. `trustbridge_migrator` is a separate
`BYPASSRLS` role used only by Prisma migrations. See
[`PRISMA_POOL_TUNING.md`](./PRISMA_POOL_TUNING.md) for role creation, grants,
and connection examples.

```
User
├── githubId (unique)
├── githubUsername (unique)
├── accessToken (encrypted at rest — AES-256-GCM ciphertext, never plaintext)
├── registration → Registration (1:1)
└── auditLogs → TokenAuditLog (1:many)

Registration
├── stellarAddress (unique)
├── funded, trustlineReady, xlmBalance, spendableXlmBalance
└── lastCheckedAt

TokenAuditLog
├── userId
├── action (token_encrypted_at_signin | token_encryption_skipped | token_decrypted | token_decrypt_failed)
├── success
└── createdAt
```

NextAuth adapter models (`Account`, `Session`, `VerificationToken`) are included for future database-session support but JWT is used by default.

---

## Horizon validation pipeline

Implemented in `src/lib/horizon.ts` using **stellar-sdk** `Horizon.Server`.

### `/api/check` flow

1. Validate G-address format via `StrKey.isValidEd25519PublicKey`
2. `server.loadAccount(address)` — 404 means unfunded
3. Parse native XLM balance from `account.balances`, then compute the
   **spendable** balance (`computeSpendableXlmBalance()`) by subtracting the
   Stellar minimum reserve (`BASE_RESERVE_XLM * (2 + subentry_count +
   num_sponsoring − num_sponsored)`) and any `selling_liabilities`
4. Check for matching asset trustline (`asset_code` + `asset_issuer`)
5. Compute readiness via `computeReadiness()` in `src/lib/readiness.ts`, using
   the spendable balance for the reserve check

### Readiness rules

| Condition | Status |
|-----------|--------|
| Not funded OR no trustline | `not_ready` |
| Funded + trustline, spendable XLM < `NEXT_PUBLIC_MIN_XLM_BALANCE` | `low_reserve` |
| Funded + trustline + sufficient spendable XLM | `ready` |

Default asset: **USDC** on Stellar mainnet (configurable via env).

Raw balance overstates what an account can actually spend: every Stellar
account locks up a minimum reserve for its subentries (trustlines, offers,
signers) and sponsorships, plus any XLM tied up in open sell offers. The
reserve check above therefore runs against `spendableXlmBalance`
(`spendable_xlm_balance` in the Horizon check response), not the raw
`xlm_balance`, so a funded account with trustlines eating its reserve is
correctly flagged `low_reserve` rather than `ready`.

### Readiness → Action reason code parity

`READINESS_ACTION_PARITY_TABLE` in `src/lib/readiness.ts` is the **single
source of truth** mapping each `ReadinessStatus` to its `WizardAction` reason
code and the minimum `HorizonCheckResult` fields that produce it. Tests in
`src/lib/readiness-copy.test.ts` drive every row through the full pipeline
(`buildCheckResult` → `computeReadiness` → `getReadinessConfig` →
`computeNextAction`) to prevent drift between the dashboard readiness check and
the trustbridge-action `reason_codes`.

| `readiness` | `action` (reason code) | Condition |
|---|---|---|
| `not_ready` | `fund_account` | Account not funded |
| `not_ready` | `add_trustline` | Funded, no USDC trustline |
| `not_ready` | `await_trustline_authorization` | Trustline present but unauthorized |
| `low_reserve` | `increase_reserve` | Authorized trustline, spendable XLM below floor |
| `ready` | `none` | Fully funded, authorized trustline, sufficient XLM |

---

## Registration flow

```mermaid
sequenceDiagram
  participant C as Contributor
  participant R as /register
  participant A as /api/check
  participant S as /api/register
  participant H as Horizon
  participant D as PostgreSQL

  C->>R: Enter G-address
  R->>A: POST (debounced)
  A->>H: loadAccount
  H-->>A: balances
  A-->>R: readiness badge
  C->>S: POST save
  S->>H: re-validate
  S->>D: upsert Registration
```

Registration enforces:

- Authenticated session
- Valid Stellar address format
- Unique `stellarAddress` across users (409 if taken)

---

## Maintainer dashboard flow

1. `GET /api/contributors` — list all registrations with computed readiness
2. **Re-check all** — `POST /api/contributors` batch-queries Horizon, updates DB
3. **Export CSV** — client-side download via `exportContributorsCsv()`

CSV columns: `github_username`, `stellar_address`, `readiness`, `funded`, `trustline`, `trustline_authorized`, `verified`, `xlm_balance`, `last_checked_at`, `spendable_xlm_balance`

---

## Contract sync

The `syncContractToPostgres()` function (`src/lib/contract-sync.ts`) performs a TRUE contract→Postgres sync, reading on-chain registrations and updating Postgres accordingly. This is distinct from Horizon re-checks, which refresh account balances and trustline status.

### How it works

1. **Fetch from contract:** Calls `get_registered_paginated()` on the Soroban contract to get all on-chain registrations
2. **Merge into Postgres:** For each on-chain registration:
   - If exists in Postgres but not in contract → keep it (don't delete)
   - If exists in contract but not in Postgres → log it (can't create without a user)
   - If exists in both → update GitHub username if changed
3. **Rate-limited:** Respects `CONTRACT_SYNC_MIN_INTERVAL_MS` to prevent hammering the RPC
4. **Never throws:** All errors are caught and returned in the result

### Merge rules

| Contract | Postgres | Action |
|----------|----------|--------|
| ✅ | ✅ | Update if GitHub username changed |
| ✅ | ❌ | Log (can't create without a user) |
| ❌ | ✅ | Keep (don't delete from Postgres) |

### Horizon re-check vs Contract sync

| Feature | Horizon Re-check | Contract Sync |
|---------|------------------|---------------|
| Purpose | Refresh account balances, trustline status | Sync on-chain registrations |
| Trigger | Manual (maintainer) or batch | Scheduler (cron) |
| Function | `refreshAllContributors()` | `syncContractToPostgres()` |
| Route | `POST /api/contributors` | `POST /api/contract-sync` |

### Lag monitoring, health & alerts (issue #659)

Contract sync tracks two progress signals in-process (`src/lib/contract-sync.ts`):

1. **Last successful sync** — recorded only when a run completes end-to-end
   (RPC fetch *and* Postgres merge). A failing run never refreshes progress.
2. **RPC cursor** — the `latestLedger` value reported by the Soroban RPC
   `simulateTransaction` response (or an injected cursor in tests). The cursor
   "advances" only when its value changes between successful runs; a frozen
   value keeps its original timestamp so the stall clock keeps ticking.

Lag is evaluated by the pure `evaluateContractSyncLag(snapshot, thresholds)`
function, so every path is testable with injected clocks and cursors — no RPC
network, no timers. State is process-local (like the rest of the module) and
read by `/api/health`, `GET /api/contract-sync` and `/api/metrics/prometheus`.

#### Configuration

| Env var | Default | Meaning |
|---|---|---|
| `CONTRACT_SYNC_LAG_THRESHOLD_MS` | `900000` (15 min) | Age of progress that counts as **lagging**. Non-positive/invalid values fall back to the default. |
| `CONTRACT_SYNC_STALL_THRESHOLD_MS` | `3600000` (60 min) | Age of progress (or of the last cursor advance) that counts as **stalled**. |
| `CONTRACT_SYNC_ALERT_WEBHOOK_URL` | _(unset)_ | Optional maintainer notification webhook (Slack-style `text` payload; same delivery semantics as `CRON_EXPORT_ALERT_WEBHOOK_URL`). Unset = alerts disabled. |
| `CONTRACT_SYNC_ALERT_PAGERDUTY_KEY` | _(unset)_ | Optional PagerDuty Events API v2 `routing_key` added to the alert payload. |
| `CONTRACT_SYNC_ALERT_COOLDOWN_MS` | `1800000` (30 min) | Minimum interval between alert *delivery attempts* (bounds retries after a failed delivery and rapid episode flapping). |

#### Statuses and reason codes

`ContractSyncLagState` = `{ status, reason, sinceLastSuccessMs,
sinceLastCursorAdvanceMs, thresholdMs, stallThresholdMs, cursor, lastSuccessAt }`.

| `status` | `reason` | Meaning |
|---|---|---|
| `ok` | `ok` | Progress within the lag threshold. |
| `ok` | `no_data` | Process has not recorded a sync yet (within the grace period). |
| `ok` | `not_configured` | Last run failed with `contract_not_configured` — sync is intentionally idle, never alerted. |
| `lagging` | `never_succeeded` | No successful sync since process start, older than the lag threshold. |
| `lagging` | `sync_delayed` | No successful sync for ≥ lag threshold, < stall threshold. |
| `stalled` | `never_succeeded` | No successful sync since process start, older than the stall threshold. |
| `stalled` | `sync_stalled` | No successful sync for ≥ stall threshold. |
| `stalled` | `cursor_stalled` | Runs succeed but the observed RPC cursor has not advanced for ≥ stall threshold (stale on-chain view). |

Recovery is automatic: the next successful run (or an advanced cursor) returns
the state to `ok` and closes the alert episode.

#### Where it is exposed

- **`GET /api/health`** → `checks.contractSync.lag` (adds `status`, `lagStatus`,
  `reason`, `sinceLastSuccessMs`, `sinceLastCursorAdvanceMs`, `thresholdMs`,
  `stallThresholdMs`, `cursor` to the existing `contractSync` check). A `lagging`
  or `stalled` state degrades `checks.contractSync.status` and therefore the
  overall health status (`healthStatusCode()` still returns `200`).
- **`GET /api/contract-sync`** → top-level `lag` alongside the existing `lastRun`.
- **`GET /api/metrics/prometheus`** → `trustbridge_contract_sync_lag_status`
  (`0=ok 1=lagging 2=stalled`, labelled with `reason`),
  `trustbridge_contract_sync_since_last_success_seconds`,
  `trustbridge_contract_sync_since_last_cursor_advance_seconds` (`-1` = no
  observation), `trustbridge_contract_sync_lag_threshold_seconds`,
  `trustbridge_contract_sync_stall_threshold_seconds`,
  `trustbridge_contract_sync_last_success_timestamp_seconds`, and the counter
  `trustbridge_contract_sync_lag_alerts_total`.

#### Maintainer notifications

Alerts fire from non-skipped `runContractSync()` runs (scheduler-driven). When
`CONTRACT_SYNC_ALERT_WEBHOOK_URL` is set, each transition into a
`lagging`/`stalled` episode posts one payload
(`source: "trustbridge-contract-sync"`, `status`, `reason`, thresholds,
progress ages, `text`, optional PagerDuty `routing_key`). Delivery is
fire-and-forget with a 5s timeout, is redacted through `redactAlertText()`,
and never throws — a webhook outage cannot affect sync results.

Anti-spam guarantees (tested):

- one successful notification per `status:reason` episode — a sustained stall
  does not re-notify;
- recovery (`ok`) closes the episode, so a *future* stall notifies again;
- failed deliveries are retried on later runs but never more often than
  `CONTRACT_SYNC_ALERT_COOLDOWN_MS`;
- no webhook configured ⇒ silent no-op.

If the scheduler stops calling `POST /api/contract-sync` entirely, no in-process
alert fires (there is no run to evaluate); lag still ages in `/api/health` and
the Prometheus gauges, so external alerting on
`trustbridge_contract_sync_lag_status` covers that failure mode.

---

| Concern | Approach |
|---------|----------|
| Server components | Landing page (stats), layout metadata |
| Client components | Register, dashboard, interactive inputs |
| Server state | React Query (`Providers.tsx`) |
| Theming | `next-themes` + CSS variables (light/dark) |
| UI primitives | shadcn/ui-style components in `src/components/ui/` |

Key components:

- `AddressInput` — debounced live `/api/check` validation
- `TrustlineStatusBadge` — readiness indicator
- `ContributorTable` — sort, filter, CSV export
- `WaveReadinessBar` — aggregate progress bar

---

## Security considerations

- **Secrets server-side only** — `GITHUB_CLIENT_SECRET`, `DATABASE_URL`, `NEXTAUTH_SECRET` never exposed to client
- **Horizon calls server-side** — `/api/check` prevents CORS/rate-limit issues and keeps validation logic centralized
- **Maintainer API guard** — `/api/contributors` verifies `isMaintainer` on every request
- **CSRF protection on mutating routes** — `POST /api/check`, `POST /api/register`, `POST /api/contributors` validate `Origin`/`Referer` against allowed hosts (see [docs/CSRF.md](../docs/CSRF.md))
- **Rate limiting on `/api/check`** — per-IP sliding window (default 10 req/min) prevents Horizon abuse; configurable via `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX_REQUESTS`
- **CSV / JSON exports** — `src/lib/csv.ts` provides `buildCsv` and `buildJson` with snapshot-tested output; used by the maintainer dashboard for Wave payout prep
- **Secrets server-side only** — `GITHUB_CLIENT_SECRET`, `DATABASE_URL`, `NEXTAUTH_SECRET`, `TOKEN_ENCRYPTION_KEY` never exposed to client
- **Tokens encrypted at rest** — `User.accessToken` is AES-256-GCM ciphertext; sign-in fails closed (stores nothing) if `TOKEN_ENCRYPTION_KEY` is missing or malformed rather than falling back to plaintext
- **No client-side access tokens** — the GitHub access token never appears on the NextAuth JWT or `session` object; it exists only encrypted in PostgreSQL, decrypted on demand server-side via `getDecryptedGithubAccessToken()`
- **Horizon calls server-side** — `/api/check` and `/api/actions/lookup` prevent CORS/rate-limit issues and keep validation logic centralized
- **Maintainer API guard** — `/api/contributors`, `/api/soroban/events`, and `/api/settings/network` verify `isMaintainer` on every request
- **Address uniqueness** — prevents duplicate payout mappings

---

## Action lookup readiness API

`GET /api/actions/lookup?address=G...` (`src/app/api/actions/lookup/route.ts`) wraps the same Horizon check used by `/api/check`, but as a cacheable `GET` that also computes a `nextAction` hint (`fund_account`, `add_trustline`, `increase_reserve`, `none`) via [`src/lib/action-lookup.ts`](../src/lib/action-lookup.ts). Results are cached for 30s per `address:asset_code:asset_issuer` key in `verificationCache` (`src/lib/cache.ts`) to absorb bursts against Horizon rate limits. The registration wizard (`AddressInput`) uses the same pure `computeNextAction()` helper to show contributors what to do next.

---

## Soroban event timeline

The maintainer dashboard's **Soroban event timeline** panel (`src/components/SorobanEventTimeline.tsx`) shows recent contract events for `SOROBAN_CONTRACT_ID`, fetched server-side via `getSorobanEventTimeline()` (`src/lib/soroban.ts`) using `stellar-sdk`'s Soroban RPC client (`SOROBAN_RPC_URL`, default `soroban-testnet.stellar.org`). Exposed through `GET /api/soroban/events` (maintainer-only). RPC outages, rate limits, or a missing `SOROBAN_CONTRACT_ID` never throw — they surface as an `errors` array the panel renders inline, with an empty event list.

---

## Network hardening

Horizon and Soroban RPC network selection is env-var driven (`NEXT_PUBLIC_HORIZON_URL`, `SOROBAN_RPC_URL`) with independent defaults that do not agree with each other — Horizon defaults to **mainnet**, Soroban RPC defaults to **testnet**. Left unchecked, this lets a maintainer validate contributor funding against one network while reading Soroban events from another with no indication anything is wrong.

[`src/lib/network-config.ts`](../src/lib/network-config.ts) classifies each resolved URL by hostname (`mainnet` / `testnet` / `custom`) and flags `mismatched: true` only when both URLs resolve to two different *known* named networks — a custom or self-hosted RPC endpoint on either side is never treated as a false positive, since it cannot be confidently classified.

- **API:** `GET /api/settings/network` (maintainer-only) returns the current classification and any warnings.
- **UI:** the `NetworkStatusPanel` component (`src/components/NetworkStatusPanel.tsx`) renders on `/dashboard`, showing the Horizon/Soroban network badges and a warning banner when mismatched.
- **Audit trail:** a mismatch writes a `network_config_mismatch_detected` entry to the existing `AuditLog` table via `recordAuditLog()`, visible through `GET /api/audit`.

This is intentionally read-only and additive — it surfaces the misconfiguration rather than attempting to auto-correct it, since the "right" network is a deployment decision, not something the dashboard can infer. The network panel contains no network switch control and does not POST to `/api/settings/network`; changing networks follows the [network switching checklist](./ENVIRONMENT.md#network-switching-checklist).

---

## Address history pagination and privacy

`GET /api/address-history` (`src/app/api/address-history/route.ts`) returns a
contributor's own `AddressHistoryRecord` timeline. Session auth and the
double-submit CSRF token gate are unchanged. Maintainers may opt in to another
user's timeline with `?userId=<id>`; non-maintainers who supply that parameter
are silently scoped back to their own `session.user.id` (IDOR prevention).

### Pagination contract

| Parameter / field | Default | Maximum | Behavior |
|-------------------|---------|---------|----------|
| `?limit=` | `50` | `100` | Values above the maximum are clamped by `validatePaginationOptions()`; non-finite values are ignored. |
| `?cursor=` | none | — | Opaque id cursor from `buildCursorResult()`. An invalid or undecodable cursor degrades to the first page rather than returning 400. |
| `nextCursor` | `null` on last page | — | Opaque cursor for the next page. |
| `hasMore` | `false` on last page | — | `true` when `limit + 1` rows were fetched. |
| `Cache-Control` | `no-store` | — | Every response is explicitly non-cacheable. |

`getAddressHistoryPage()` (`src/lib/address-history.ts`) selects only `id`,
`newAddress`, `changeType`, and `recordedAt`, orders by `recordedAt desc` with
`id desc` as the tie-breaker, and takes `limit + 1` rows before building the
cursor page. The legacy `getAddressHistory()` remains unchanged for self-service
export helpers. `AddressHistoryPanel` uses `useInfiniteQuery` and renders a
"Load more" button until `hasMore` is false.

### Field projection matrix

| Viewer | Target | `stellarAddress` | `previousAddress` |
|--------|--------|------------------|-------------------|
| Self (`targetUserId === session.user.id`) | Own timeline | Raw G-address | Never returned |
| Maintainer, `?userId=<other>` | Other contributor | Stable `redacted:<12 hex chars>` pseudonym (SHA-256 prefix) | Never returned |
| Any other viewer | Other contributor | `[unavailable]` | Never returned |

The projection is pure (`projectAddressHistoryEntry()`), so the field matrix is
unit-tested independently of the route. Maintainer lookups write an
`address_history.maintainer_lookup` audit entry via `recordAuditLog()` with
non-address metadata only (`resultCount`, `hasMore`, `cursorProvided`); audit
logs never contain raw or pseudonymized addresses.

---

## Future: Soroban registry

This section covers the full lifecycle of Soroban integration: the read path that ships today, and the write-through path that is designed but intentionally **not yet implemented**.

### Read path (implemented today)

- `getSorobanEventTimeline()` (`src/lib/soroban.ts`) opens a `stellar-sdk` `rpc.Server` against `SOROBAN_RPC_URL` (default `soroban-testnet.stellar.org`), reads the latest ledger, and fetches recent events for `SOROBAN_CONTRACT_ID` over a fixed ~7-hour ledger window.
- Exposed via `GET /api/soroban/events` (`src/app/api/soroban/events/route.ts`), guarded by `isMaintainer` — same guard pattern as `/api/contributors`.
- **Never throws.** A missing `SOROBAN_CONTRACT_ID` short-circuits before any RPC call and returns `{ events: [], latestLedger: 0, errors: ["SOROBAN_CONTRACT_ID is not configured"] }`. An RPC failure (outage, rate limit, timeout) is caught and returns `{ events: [], latestLedger: 0, errors: ["Soroban RPC error: <message>"] }`. Either way the API responds `200` with an `errors` array the `SorobanEventTimeline` panel renders inline — the maintainer dashboard degrades gracefully instead of failing.
- No caching layer sits in front of this call today (unlike `/api/actions/lookup`, which caches Horizon reads for 30s in `src/lib/cache.ts`); each request re-queries the RPC endpoint. A cache would be a reasonable addition if this panel sees high-frequency polling.
- Unit coverage: `src/lib/soroban.test.ts` (success, missing config, RPC failure) and `src/app/api/soroban/events/route.test.ts` (maintainer guard: 403 for anonymous/non-maintainer, 200 with the timeline payload for a maintainer).

### Write-through path (implemented)

The write-through path is now implemented (`src/lib/soroban-register.ts`), wired into `/api/register`'s `POST` handler, with real on-chain execution logic:

- **PostgreSQL stays the source of truth.** A Soroban write is a mirror, not a replacement — dashboard reads, Wave aggregation, and CSV export continue to query Postgres exclusively.
- **Ordering:** the contract write is attempted in `/api/register`'s `POST` handler **after** `prisma.registration.upsert()` resolves successfully — never before, and never in a way that blocks or gates the Postgres write. Implementation: `mirrorRegistrationToSoroban(registration, githubUsername)` is called without `await`, allowing it to complete asynchronously after the HTTP response returns.
- **Best-effort and failure-isolated:** the write attempt is wrapped in `mirrorRegistrationToSoroban()` (`src/lib/soroban-register.ts`) so that a Soroban RPC outage, rate limit, or a missing `SOROBAN_CONTRACT_ID` can never fail the request. Follows the `getSorobanEventTimeline()` "never throw, return an `errors` array" convention — returns a `SorobanRegistrationResult` with `success` boolean and `errors[]`. Errors are logged to console but never surfaced as a request failure.
- **Zero on-chain dependency for the core flow:** contributors register successfully with `SOROBAN_CONTRACT_ID` unset (the write is skipped with no errors). Registration works end-to-end even if Soroban is down.
- **Implementation details:**
  - Uses `stellar-sdk` `rpc.Server` to connect to `SOROBAN_RPC_URL`
  - Signs transactions with `SOROBAN_SECRET_KEY` (fee-payer secret key)
  - Calls `register(contributor: Address, github_username: Bytes)` on the contract
  - Handles `PENDING` status (submitted but not yet confirmed)
  - Handles `ERROR` status with specific error codes
  - 30-second timeout for transaction submission
  - Never throws — all errors are caught and returned in the `errors` array

### Edge cases

| Case | Read path (today) | Write-through (design) |
|------|--------------------|--------------------------|
| RPC outage / timeout | Caught, `errors: ["Soroban RPC error: ..."]`, empty events, `200` response | Caught, logged, registration still succeeds |
| Missing/invalid `SOROBAN_CONTRACT_ID` | Short-circuits before any RPC call, `errors: ["SOROBAN_CONTRACT_ID is not configured"]` | Write attempt skipped entirely; registration unaffected |
| Rate limiting | Same as outage — surfaces in `errors`, no throw | Same as outage — best-effort, never blocks Postgres |

### Out of scope for this iteration

End-to-end/browser coverage (e.g. Playwright) for the event timeline panel and any future write-through flow is a deliberate follow-up, not a gap in this pass — this repo currently has no Playwright/e2e harness, and adding one is a separate infrastructure change (new CI browser setup) tracked independently of this documentation and unit/API test work.

## Wave Public Status Banner

`GET /api/wave-status` (public, 60 req/min rate-limited) returns a typed
`WavePublicStatus` payload computed by `getWavePublicStatus()` in
[`src/lib/wave-status.ts`](../src/lib/wave-status.ts). It merges two
independent operational signals:

| Signal | Source | Active when |
|--------|--------|-------------|
| Freeze window | `isFreezeWindowActive()` | `FREEZE_WINDOW_ENABLED=true` and now is in `[start, end]` |
| Contract-sync queue lag | `getContractSyncLagState()` | lag.status is `lagging` or `stalled` |

The combined `overallStatus` field drives the `WaveStatusBanner` component:

| `overallStatus` | Meaning |
|---|---|
| `ok` | No active issues. |
| `frozen` | Roster frozen; rechecks and address changes disabled. |
| `degraded` | Contract sync is lagging or stalled; dashboard data may be stale. |
| `frozen_and_degraded` | Both signals active simultaneously. |

`getWavePublicStatus()` accepts an `options` parameter with injectable
`freezeState`, `lagState`, and `now` for deterministic unit testing without
I/O. If either subsystem throws at runtime the corresponding signal defaults to
the safest non-alarming value so the route never returns 500.

---



GitHub webhook logic is separated from Next.js App Router route files so that:

1. **Next.js static analysis** sees only HTTP handler exports (`GET`, `POST`, `OPTIONS`, and `runtime` / `dynamic` config) in `route.ts` files — no stray helpers that the bundler might interpret as additional route entries.
2. **Shared helpers can be imported** from the replay route and tests without creating cross-route import cycles.
3. **Tree-shaking** keeps the edge/Node.js bundle lean; helpers that are only needed server-side are still marked `import "server-only"` inside the lib module.

### File layout

```
src/
  lib/
    github-org-membership-webhook.ts   ← ALL shared logic lives here
      verifyWebhookSignature()           HMAC-SHA256, constant-time compare
      processGithubOrgMembershipEvent()  Prisma upsert + audit log
      GithubOrgMembershipPayload (type)
      WebhookVerificationResult (type)
      ProcessEventResult (type)

  app/api/webhooks/
    github-org-membership/
      route.ts          ← exports POST only; imports from @/lib
      replay/
        route.ts        ← maintainer-only replay; imports from @/lib (not from sibling route)

tests/api/
  github-org-membership-webhook.test.ts
    ├── verifyWebhookSignature  (pure unit — lib path)
    ├── processGithubOrgMembershipEvent  (lib path)
    ├── POST /api/webhooks/github-org-membership  (route)
    └── POST /api/webhooks/github-org-membership/replay  (route)
```

### Adding a new webhook type

1. Create `src/lib/<event-type>-webhook.ts` with `verify*` and `process*` helpers.
2. Create `src/app/api/webhooks/<event-type>/route.ts` that imports from the lib module.
3. Add tests under `tests/api/<event-type>-webhook.test.ts` importing from lib, not from the route.
4. Document the module here.

### Environment variables

| Variable | Purpose |
|----------|---------|
| `GITHUB_WEBHOOK_SECRET` | HMAC secret shared with GitHub; required for all `github-org-membership` webhooks |
### Unified Transactional Outbox for Soroban write-through (#199, #488, #793)

To ensure reliable write-through to Soroban without losing registrations during chain or RPC outages, while supporting fast, hermetic unit tests:

1. **Unified Outbox Abstraction (`src/lib/soroban-outbox.ts`):** Unifies production transactional writes with an in-memory adapter sink (`setSorobanOutboxSink`) for unit tests. In production runtime, `enqueueSorobanOutbox()` creates persistent `SorobanOutbox` rows in PostgreSQL (scoped by `maintainerOrgId`, with optional `idempotencyKey`). In tests, the registered sink handles delivery directly in memory without database dependencies.
2. **Transactional Enqueue:** During registration write paths, `enqueueSorobanOutbox()` stages the mirror payload with `status: PENDING`. Duplicate exports have been consolidated under `src/lib/soroban-outbox.ts`.
3. **Outbox Worker (`processSorobanOutbox()`):** Background workers (`scripts/worker.mjs` / `src/lib/soroban-outbox-worker.ts`) periodically fetch due `PENDING` rows and expired-lease `PROCESSING` rows, claiming each atomically via `updateMany` compare-and-swap before invoking `mirrorRegistrationToSoroban()`.
4. **Lease-Guarded Delivery Claims & Concurrency Assumptions (#793):**
   - **Atomic lease acquisition:** Each claim sets `status: PROCESSING` and advances `nextAttemptAt` (or `leaseExpiresAt` in memory) to `now + leaseMs` (default `30_000` ms, configurable via `SOROBAN_OUTBOX_LEASE_MS` within `1..600_000` ms). Under concurrent workers, only one worker's compare-and-swap succeeds (`count === 1`).
   - **Fencing & lease expiry reclamation:** In-memory claims (`claimSorobanOutboxEntry`, `claimNextSorobanOutboxEntries`, `drainSorobanOutboxWithLease`) issue a unique `leaseToken` fencing token verified by `completeSorobanOutboxClaim`, `failSorobanOutboxClaim`, and `releaseSorobanOutboxClaim`. If a worker stalls past `leaseExpiresAt`, another worker may reclaim the entry and the stalled worker's late mutation is rejected with `STALE_LEASE_TOKEN`. In `processSorobanOutbox()`, a worker whose lease expires mid-delivery logs `soroban_outbox_lease_expired` and skips finalizing so it cannot clobber a new lease owner.
   - **Mid-flight cancel/pause safety:** Passing an `AbortSignal` to `drainSorobanOutboxWithLease()` or `processSorobanOutbox()` cleanly releases newly claimed entries back to `PENDING` without incrementing `attempts` or leaving stuck `PROCESSING` rows.
   - **Stable reason codes (`SOROBAN_OUTBOX_REASON_CODES`):** `INVALID_PAYLOAD`, `INVALID_WORKER_ID`, `INVALID_LEASE_MS`, `INVALID_LEASE_TOKEN`, `INVALID_BATCH_SIZE`, `ENTRY_NOT_FOUND`, `ALREADY_CLAIMED`, `ALREADY_COMPLETED`, `NOT_CLAIMABLE`, `STALE_LEASE_TOKEN`.
   - **Assumptions for Wave operators:** Exactly-once delivery claims hold within a lease window assuming bounded clock skew across worker hosts (clock skew must be significantly smaller than `SOROBAN_OUTBOX_LEASE_MS`) and idempotent downstream Soroban/off-chain consumers if a worker crashes *after* submitting on-chain but *before* committing `COMPLETED`.
5. **Retry Backoff & Audit Trail:** On success, outbox records transition to `COMPLETED`. On failures, records retry with exponential backoff up to `maxAttempts` (default 5). If `maxAttempts` is exhausted, status transitions to `FAILED` and an audit event (`soroban_outbox_exhausted`) is logged.

#### Retry schedule (`computeOutboxRetryDelayMs`)

| Attempt | Cap (before jitter) | Jitter range |
|---------|-------------------|--------------|
| 1 | 2 s | [0, 2 s] |
| 2 | 8 s | [0, 8 s] |
| 3 | 32 s | [0, 32 s] |
| 4 | 128 s (~2 min) | [0, 128 s] |
| ≥ 5 | 300 s (5 min ceiling) | [0, 300 s] |

#### Reason codes

| Audit action | When |
|---|---|
| `soroban_outbox_exhausted` | An entry's `attempts` reached `maxAttempts`; entry parked as poison message. |

6. **Poison-Message Parking & Jittered Backoff (#752/#753):** Entries that exhaust `maxAttempts` are parked as `FAILED` (see `listSorobanOutboxDeadLetters` / in-memory `listPoisonedEntries`). Retries use `computeOutboxRetryDelayMs()` (base 2s, factor 4, ceiling 5 min, full jitter via `computeJitteredDelay`).



---

### Soroban Event Cursor & Backfill (#198)

To support historical event timeline syncing without missing past ledger events:

1. **Persistent Event Cursor (`SorobanEventCursor`):** Stores event paging tokens and cursors per `maintainerOrgId` + `eventType` in `prisma.sorobanEventCursor`.
2. **Background Backfill (`backfillSorobanEvents()`):** `src/lib/soroban-events-backfill.ts` processes historical events idempotently and persists the latest paging token.
3. **Non-Blocking:** Backfills run asynchronously in background workers without blocking HTTP requests.

---

## CORS Policy

The trustbridge-action runs **server-side** (Node.js fetch in GitHub Actions), so CORS does not apply to its calls. However, the public endpoints `/api/actions/lookup` and `/api/check` may be called from browser-based tools (Swagger UI, custom scripts), so we lock them down defensively.

### Configuration

CORS headers are applied via `next.config.mjs` → `headers()`:

| Header | Value |
|--------|-------|
| `Access-Control-Allow-Origin` | `https://github.com` |
| `Access-Control-Allow-Methods` | `GET, POST, OPTIONS` |
| `Access-Control-Allow-Headers` | `Content-Type, Authorization, X-Cache-Bypass` |
| `Access-Control-Max-Age` | `86400` (24 hours) |
| `Vary` | `Origin` |

### Security constraints

- **Single origin, no multi-value lists.** The CORS specification requires `Access-Control-Allow-Origin` to specify either a single origin or `*`. Browsers reject comma-separated origin lists. Next.js statically sets `ALLOWED_ORIGIN`. Dynamic origin checking across multiple domains can be handled dynamically in middleware or route handlers if needed.
- **No wildcard (`*`) with credentials.** The allowed origin is explicitly specified.
- **Default deny.** Only the two paths above receive CORS headers. Authenticated endpoints (`/api/register`, `/api/contributors`, `/api/stats`) are same-origin only.
- **No credentials header.** `Access-Control-Allow-Credentials` is intentionally omitted — these endpoints don't use cookies.
- **To configure the allowed origin**, update `ALLOWED_ORIGIN` in `next.config.mjs`.

### Public CORS helper (`src/lib/public-cors.ts`)

Unauthenticated, PII-free route handlers set their own CORS headers with `withPublicCors()` (actual responses) and `publicOptionsResponse(methods)` (204 preflights):

| Header | Value |
|--------|-------|
| `Access-Control-Allow-Origin` | `*` |
| `Access-Control-Allow-Headers` | `Content-Type, X-Cache-Bypass` |
| `Access-Control-Max-Age` | `86400` (24 hours) |
| `Access-Control-Allow-Methods` / `Allow` | preflight only — `GET, OPTIONS` (`POST, OPTIONS` for `/api/check`) |

`Access-Control-Allow-Credentials` is never set, so browsers never send cookies cross-origin to these routes. Only `/api/actions/lookup`, `/api/check`, `/api/contract-sync` (GET status), `/api/health`, `/api/openapi.json` and `/api/stats` may use the helper; `src/lib/public-cors.test.ts` fails if any other route imports it.

### Tests

CORS configuration is tested in `tests/unit/cors.test.ts`:
- Verifies correct origins are allowed
- Verifies no wildcard origin
- Verifies authenticated endpoints are excluded

---

## Related docs

- [Project structure](./PROJECT_STRUCTURE.md)
- [Environment variables](./ENVIRONMENT.md)
- [Deployment](./DEPLOYMENT.md)
- [Contributing](./CONTRIBUTING.md)

## Badge rendering parity (#682)

`src/lib/badge-svg.ts` shares one theme table between the dashboard readiness
statuses and the trustbridge-action state aliases `pass` / `fail` / `skipped`,
using the Action's shields.io colors (brightgreen/red/lightgrey). XML escaping,
accessibility labels, badge signing and the signed `/api/badge/[username]` route
are unchanged. Input-to-text/color fixtures are in
[BADGE_PARITY.md](./BADGE_PARITY.md).

---

## Appendix: Action cache key composition (#686)

`GET /api/actions/lookup` now keys its 30-second in-process cache with
`action-lookup:<orgId>:<network>:<address>:<assetCode>:<assetIssuer>` via
`buildActionLookupCacheKey()` in `src/lib/action-lookup.ts`. Org comes from a
validated `?org=` parameter (allow-listed against the configured orgs) or
`GITHUB_MAINTAINER_ORG` (fallback `default`); network is derived from the
normalized resolved Horizon and Soroban RPC URLs. All components are escaped,
so no org/network can bleed into another's cached result. Public CORS,
rate-limit headers, the 30 s TTL and its `Cache-Control` headers are unchanged.
See [ACTION_LOOKUP_CACHE.md](./ACTION_LOOKUP_CACHE.md).

---

## Registry mode (`REGISTRY_MODE`)

`src/lib/registry-mode.ts` exposes a single function `getRegistryMode()` that
every contributor-facing REST endpoint reads to stamp `registryMode` onto its
response payload.  The field tells the front-end (and downstream consumers such
as Wave tooling) whether data freshness is driven by **manual maintainer
rechecks** or by an **automated contract-sync job**.

### Modes

| Value | Meaning | Who keeps data fresh |
|---|---|---|
| `"live"` *(default)* | Postgres reflects the last manual Horizon recheck. Maintainers must trigger `POST /api/contributors` to refresh readiness data. | Maintainer, on demand |
| `"synced"` | A scheduled `syncContractToPostgres()` job keeps Postgres in sync with on-chain registrations. Manual rechecks are still allowed but not required. | Background cron, automatically |

**Reads are identical in both modes** — Postgres is always the source of truth.
The mode only changes what the API reports about *expected freshness*, not what
it queries.

### Fail-open design

An unrecognized or missing `REGISTRY_MODE` value falls back to `"live"` rather
than refusing to boot.  This means a typo'd env var never breaks read endpoints
— it just silently defaults.  Operators should validate their env vars using
`GET /api/health`, which surfaces `registryMode` in its response.

### Env var

```bash
# Optional. Accepts "live" (default) or "synced".
# Value is normalised (trimmed, lowercased) before evaluation.
REGISTRY_MODE=synced
```

### Where the value surfaces

Both `GET /api/contributors` and `GET /api/contributors/paginated` include
`registryMode` at the top level of their JSON response so the maintainer
dashboard can display the correct freshness label:

```json
{
  "contributors": [...],
  "total": 42,
  "registryMode": "synced"
}
```

### Migrating between modes

#### Switching from `"live"` to `"synced"`

Prerequisites:
1. Deploy `src/lib/contract-sync.ts` and verify at least one successful run
   (`GET /api/contract-sync` → `lastRun.status === "ok"`).
2. Confirm the contract-sync cron is configured and not in a `stalled` state
   (`GET /api/health` → `checks.contractSync.lag.status === "ok"`).
3. Run a final manual batch recheck (`POST /api/contributors`) so Postgres
   starts the synced period with fresh Horizon data.

Activation:
```bash
# Vercel
vercel env add REGISTRY_MODE production  # value: synced
# Then redeploy to pick up the new value.
```

The flag is read on every request — no restart beyond the redeploy is needed.

Validation:
- `GET /api/contributors` → response includes `"registryMode": "synced"`.
- Maintainer dashboard heading changes from "Live" to "Synced" (if the UI
  reads the field).

#### Switching back from `"synced"` to `"live"`

Remove or blank `REGISTRY_MODE` (or set it to `"live"`) and redeploy.  The
fall-open default means no contributors are locked out during the transition.
Run a manual batch recheck immediately after to ensure Horizon data is fresh.

### Failure modes

| Situation | Behaviour |
|---|---|
| `REGISTRY_MODE` unset | Falls back to `"live"` |
| `REGISTRY_MODE` set to an invalid value (e.g. `"offline"`) | Falls back to `"live"` with no error |
| `REGISTRY_MODE` set to whitespace-only | Treated as unset; falls back to `"live"` |
| Contract-sync stalled while `REGISTRY_MODE=synced` | `GET /api/health` degrades `contractSync.lag.status`; operator alert fires via webhook. Data reads continue normally from Postgres — no 5xx. |
| Contract-sync misconfigured (`SOROBAN_CONTRACT_ID` missing) | Sync skipped; `registryMode` still reports `"synced"` if configured — operator should revert to `"live"` or fix the contract ID. |

### Testing

```bash
npx vitest run src/lib/registry-mode.test.ts
```

The test suite covers defaults, explicit values, normalisation
(case-insensitive, whitespace trimming), all documented failure paths, type
safety, and idempotency.  No DB or network is required.
