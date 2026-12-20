import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(),
  extractClientIp: vi.fn(() => "203.0.113.7"),
  buildRateLimitHeaders: vi.fn(() => ({
    "RateLimit-Limit": "60",
    "RateLimit-Remaining": "59",
    "RateLimit-Reset": "0",
  })),
}));

vi.mock("@/lib/wave-status-server", () => ({
  getWavePublicStatus: vi.fn(),
}));

import {
  buildRateLimitHeaders,
  checkRateLimit,
  extractClientIp,
} from "@/lib/rate-limit";
import { getWavePublicStatus } from "@/lib/wave-status-server";
import { GET } from "@/app/api/wave-status/route";
import type { WavePublicStatus } from "@/lib/wave-status";

const HEALTHY_STATUS: WavePublicStatus = {
  overallStatus: "ok",
  freeze: { active: false, reason: null, start: null, end: null },
  queueLag: {
    status: "ok",
    reason: "ok",
    sinceLastSuccessMs: 60_000,
    thresholdMs: 900_000,
  },
  message: "Wave systems are operating normally.",
  computedAt: "2026-09-25T01:00:00.000Z",
};

function request() {
  return new NextRequest("http://localhost:3000/api/wave-status", {
    headers: { "x-forwarded-for": "203.0.113.7" },
  });
}

describe("GET /api/wave-status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkRateLimit).mockReturnValue({
      allowed: true,
      retryAfter: 0,
      remaining: 59,
    });
    vi.mocked(buildRateLimitHeaders).mockReturnValue({
      "RateLimit-Limit": "60",
      "RateLimit-Remaining": "59",
      "RateLimit-Reset": "0",
    });
    vi.mocked(getWavePublicStatus).mockResolvedValue(HEALTHY_STATUS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves the operational status publicly with short-lived cache headers", async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(HEALTHY_STATUS);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=15, stale-while-revalidate=30"
    );
    expect(response.headers.get("RateLimit-Limit")).toBe("60");
    expect(extractClientIp).toHaveBeenCalledOnce();
    expect(checkRateLimit).toHaveBeenCalledWith("wave-status:203.0.113.7", {
      maxRequests: 60,
      windowMs: 60_000,
    });
    expect(getWavePublicStatus).toHaveBeenCalledOnce();
  });

  it("returns a non-cacheable 429 and does not compute status when rate limited", async () => {
    vi.mocked(checkRateLimit).mockReturnValue({
      allowed: false,
      retryAfter: 30,
      remaining: 0,
    });
    vi.mocked(buildRateLimitHeaders).mockReturnValue({
      "RateLimit-Limit": "60",
      "RateLimit-Remaining": "0",
      "RateLimit-Reset": "30",
      "Retry-After": "30",
    });

    const response = await GET(request());

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: "Too many requests",
      code: "RATE_LIMIT_EXCEEDED",
    });
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(getWavePublicStatus).not.toHaveBeenCalled();
  });

  it("returns a degraded status without hiding the failure signal", async () => {
    const degradedStatus: WavePublicStatus = {
      ...HEALTHY_STATUS,
      overallStatus: "degraded",
      queueLag: {
        status: "stalled",
        reason: "sync_stalled",
        sinceLastSuccessMs: 3_700_000,
        thresholdMs: 900_000,
      },
      message: "Contract sync has stalled. Dashboard data may not reflect recent on-chain activity.",
    };
    vi.mocked(getWavePublicStatus).mockResolvedValue(degradedStatus);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(degradedStatus);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=15, stale-while-revalidate=30"
    );
  });
});
