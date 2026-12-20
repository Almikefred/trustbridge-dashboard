import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/soroban-outbox", () => ({
  getOutboxLagState: vi.fn(),
}));

vi.mock("@/lib/contract-sync", () => ({
  getContractSyncHealth: vi.fn(() => null),
  getContractSyncLagState: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {},
}));

vi.mock("@/lib/stale-export", () => ({
  buildStalenessSummary: vi.fn(),
}));

vi.mock("@/lib/registrations", () => ({
  toContributorRow: vi.fn(),
}));

vi.mock("@/lib/sentry", () => ({
  captureException: vi.fn(),
}));

import { captureException } from "@/lib/sentry";
import { getOutboxLagState } from "@/lib/soroban-outbox";
import { healthStatusCode, probeOutboxLag } from "@/lib/health";

describe("healthStatusCode", () => {
  it.each([
    ["ok", 200],
    ["degraded", 200],
    ["error", 503],
  ] as const)("maps %s health to HTTP %i", (status, expectedCode) => {
    expect(healthStatusCode(status)).toBe(expectedCode);
  });
});

describe("probeOutboxLag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports healthy outbox state as ok", async () => {
    vi.mocked(getOutboxLagState).mockResolvedValue({
      lagStatus: "ok",
      reason: "ok",
      pendingCount: 0,
      oldestPendingAgeMs: null,
      thresholdMs: 300_000,
    });

    await expect(probeOutboxLag()).resolves.toEqual({
      status: "ok",
      lagStatus: "ok",
      reason: "ok",
      pendingCount: 0,
      oldestPendingAgeMs: null,
      thresholdMs: 300_000,
    });
  });

  it("reports outbox lag above the threshold as degraded", async () => {
    vi.mocked(getOutboxLagState).mockResolvedValue({
      lagStatus: "lagging",
      reason: "lag_exceeded",
      pendingCount: 3,
      oldestPendingAgeMs: 300_001,
      thresholdMs: 300_000,
    });

    await expect(probeOutboxLag()).resolves.toMatchObject({
      status: "degraded",
      lagStatus: "lagging",
      reason: "lag_exceeded",
      oldestPendingAgeMs: 300_001,
      thresholdMs: 300_000,
    });
  });

  it("surfaces outbox query failures as degraded with a stable reason", async () => {
    const error = new Error("outbox database unavailable");
    vi.mocked(getOutboxLagState).mockRejectedValue(error);

    await expect(probeOutboxLag()).resolves.toMatchObject({
      status: "degraded",
      lagStatus: "error",
      reason: "query_failed",
      error: "outbox database unavailable",
    });
    expect(captureException).toHaveBeenCalledWith(error);
  });
});
