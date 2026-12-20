import { NextResponse } from "next/server";

import { publicOptionsResponse, withPublicCors } from "@/lib/public-cors";
import { healthStatusCode, runHealthChecks } from "@/lib/health";
export type { HealthStatus, HealthResponse } from "@/lib/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health
 *
 * Lightweight liveness + readiness probe for the TrustBridge Dashboard.
 *
 * Consumed by `NetworkStatusPanel` to render live RPC health. The response
 * shape is the `HealthResponse` contract from `@/lib/health`; the panel
 * tolerates partial payloads, but this route always returns a well-formed
 * body so operators get a stable contract.
 *
 * Deep readiness (including the Soroban outbox lag probe) is opt-in via
 * `?deep=1`. It is NOT authz-gated: it only adds outbox backlog counts and
 * ages, and is never cached. Shallow requests keep the public, cacheable
 * contract. `ok` and `degraded` responses are HTTP 200; `error` and an
 * unhandled probe failure are HTTP 503 so load balancers can remove an
 * unhealthy instance from rotation.
 */
export async function GET(request: Request) {
  const deep = new URL(request.url).searchParams.get("deep") === "1";

  let body:
    | Awaited<ReturnType<typeof runHealthChecks>>
    | {
        status: "unavailable";
        checks: never[];
        timestamp: string;
        error: string;
      };
  let statusCode: number;
  try {
    body = await runHealthChecks({ deep });
    statusCode = healthStatusCode(body.status);
  } catch (error) {
    // Never let a probe failure surface as an unhandled 500 — the panel
    // renders this as an "unavailable" state instead of crashing.
    body = {
      status: "unavailable" as const,
      checks: [],
      timestamp: new Date().toISOString(),
      error: error instanceof Error ? error.message : "Health check failed",
    };
    statusCode = healthStatusCode("error");
  }

  // Deep responses are authz-gated and must never be cached by shared caches.
  const cacheControl = deep
    ? "private, no-store"
    : "public, max-age=30, stale-while-revalidate=60";

  return withPublicCors(
    NextResponse.json(body, {
      status: statusCode,
      headers: {
        "Cache-Control": cacheControl,
      },
    })
  );
}

export function OPTIONS() {
  return publicOptionsResponse("GET, OPTIONS");
}
