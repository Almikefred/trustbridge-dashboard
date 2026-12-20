import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runHealthChecks: vi.fn(),
  healthStatusCode: vi.fn((status: string) => (status === "error" ? 503 : 200)),
}));

vi.mock("@/lib/health", () => mocks);

import { GET } from "@/app/api/health/route";
import type { HealthResponse, HealthStatus } from "@/lib/health";

function healthResponse(status: HealthStatus): HealthResponse {
  const dependencyStatus: HealthStatus = status === "error" ? "error" : "ok";
  return {
    status,
    timestamp: "2026-12-19T08:00:00.000Z",
    checks: {
      database: { status: dependencyStatus, latencyMs: 1 },
      queue: { status: "ok", latencyMs: 1 },
      horizon: { status: status === "degraded" ? "degraded" : "ok", latencyMs: 1 },
      sorobanRpc: { status: "ok", latencyMs: 1 },
      csvStaleness: {
        status: "ok",
        staleCount: 0,
        totalCount: 0,
        stalePercent: 0,
        warning: "",
      },
      contractSync: {
        status: "ok",
        lastRunAt: null,
        lag: {
          status: "ok",
          lagStatus: "ok",
          reason: "no_data",
          sinceLastSuccessMs: null,
          sinceLastCursorAdvanceMs: null,
          thresholdMs: 900_000,
          stallThresholdMs: 3_600_000,
          cursor: null,
        },
      },
    },
    version: "test",
  };
}

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["ok", 200],
    ["degraded", 200],
    ["error", 503],
  ] as const)("uses the shared HTTP mapping for %s status", async (status, expectedCode) => {
    const body = healthResponse(status);
    mocks.runHealthChecks.mockResolvedValue(body);

    const response = await GET(new Request("http://localhost/api/health"));

    expect(response.status).toBe(expectedCode);
    expect(await response.json()).toEqual(body);
    expect(mocks.healthStatusCode).toHaveBeenCalledWith(status);
  });

  it("returns 503 when health checks throw", async () => {
    mocks.runHealthChecks.mockRejectedValue(new Error("probe failed"));

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      status: "unavailable",
      error: "probe failed",
    });
    expect(mocks.healthStatusCode).toHaveBeenCalledWith("error");
  });

  it("keeps deep health responses private and uncached", async () => {
    const body = healthResponse("ok");
    mocks.runHealthChecks.mockResolvedValue(body);

    const response = await GET(new Request("http://localhost/api/health?deep=1"));

    expect(mocks.runHealthChecks).toHaveBeenCalledWith({ deep: true });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
