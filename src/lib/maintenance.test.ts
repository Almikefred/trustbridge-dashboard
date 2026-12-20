import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/feature-flags", () => ({
  isFeatureEnabled: vi.fn(),
}));

import { isFeatureEnabled } from "@/lib/feature-flags";
import {
  cancelWindow,
  createWindow,
  isMaintenanceBypassPath,
  isMaintenanceMode,
  isMaintenanceModeFromEnv,
  MAINTENANCE_BYPASS_PREFIXES,
  MAX_MESSAGE_LENGTH,
  publicWindows,
  shouldBlockForMaintenance,
  validateWindow,
  windowStatus,
  type MaintenanceWindow,
} from "@/lib/maintenance";

const NOW = new Date("2026-12-19T08:00:00.000Z");
const VALID_INPUT = {
  id: "planned-maintenance",
  message: "Scheduled maintenance",
  startsAt: "2026-12-19T09:00:00.000Z",
  endsAt: "2026-12-19T10:00:00.000Z",
  severity: "warning",
};

function makeWindow(
  id: string,
  startsAt: string,
  endsAt: string,
  overrides: Partial<MaintenanceWindow> = {}
): MaintenanceWindow {
  return {
    id,
    message: id,
    startsAt,
    endsAt,
    severity: "info",
    ...overrides,
  };
}

describe("maintenance windows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.MAINTENANCE;
    delete process.env.MAINTENANCE_MESSAGE;
  });

  describe("validateWindow", () => {
    it("accepts and normalizes a valid planned window", () => {
      expect(
        validateWindow({
          ...VALID_INPUT,
          id: " planned-maintenance ",
          message: " Scheduled maintenance ",
        })
      ).toEqual({
        ok: true,
        value: {
          ...VALID_INPUT,
          id: "planned-maintenance",
          message: "Scheduled maintenance",
        },
      });
    });

    it("rejects an inverted or zero-length window with a stable reason", () => {
      const result = validateWindow({
        ...VALID_INPUT,
        startsAt: "2026-12-19T10:00:00.000Z",
        endsAt: "2026-12-19T10:00:00.000Z",
      });

      expect(result).toEqual({
        ok: false,
        code: "end_before_start",
        message: "endsAt must be after startsAt",
      });
    });

    it("rejects messages longer than the documented limit", () => {
      const result = validateWindow({
        ...VALID_INPUT,
        message: "x".repeat(MAX_MESSAGE_LENGTH + 1),
      });

      expect(result).toMatchObject({
        ok: false,
        code: "message_too_long",
      });
    });

    it("rejects malformed timestamps with a stable reason", () => {
      const result = validateWindow({
        ...VALID_INPUT,
        startsAt: "not-a-timestamp",
      });

      expect(result).toMatchObject({
        ok: false,
        code: "invalid_timestamp",
      });
    });
  });

  describe("windowStatus", () => {
    it.each([
      ["upcoming", "2026-12-19T09:00:00.000Z", "2026-12-19T10:00:00.000Z"],
      ["active", "2026-12-19T07:00:00.000Z", "2026-12-19T09:00:00.000Z"],
      ["expired", "2026-12-19T06:00:00.000Z", "2026-12-19T07:00:00.000Z"],
    ] as const)("returns %s for the corresponding time range", (expected, start, end) => {
      expect(windowStatus(makeWindow(expected, start, end), NOW)).toBe(expected);
    });

    it("reports a past cancelled window as cancelled", () => {
      const window = makeWindow(
        "cancelled",
        "2026-12-19T06:00:00.000Z",
        "2026-12-19T07:00:00.000Z",
        { cancelledAt: "2026-12-19T06:30:00.000Z" }
      );

      expect(windowStatus(window, NOW)).toBe("cancelled");
    });
  });

  describe("createWindow", () => {
    it("creates a valid window without mutating the existing list", () => {
      const existing = [makeWindow("existing", "2026-12-18T09:00:00.000Z", "2026-12-18T10:00:00.000Z")];

      const result = createWindow(existing, VALID_INPUT);

      expect(result).toEqual({
        ok: true,
        value: [...existing, { ...VALID_INPUT }],
      });
      expect(existing).toHaveLength(1);
    });

    it("is idempotent for a duplicate window with identical content", () => {
      const existing = [{ ...VALID_INPUT }];

      const result = createWindow(existing, VALID_INPUT);

      expect(result).toEqual({ ok: true, value: existing });
      expect(result.value).not.toBe(existing);
    });

    it("rejects a conflicting duplicate id without changing existing windows", () => {
      const existing = [{ ...VALID_INPUT }];
      const result = createWindow(existing, { ...VALID_INPUT, message: "Different message" });

      expect(result).toMatchObject({
        ok: false,
        code: "missing_id",
      });
      expect(existing[0].message).toBe(VALID_INPUT.message);
    });
  });

  describe("cancelWindow", () => {
    it("returns not_found when cancelling an unknown window", () => {
      expect(cancelWindow([], "missing-window", NOW)).toEqual({
        ok: false,
        code: "not_found",
        message: "window missing-window not found",
      });
    });

    it("cancels a known window with the injected timestamp", () => {
      const existing = [{ ...VALID_INPUT }];

      expect(cancelWindow(existing, VALID_INPUT.id, NOW)).toEqual({
        ok: true,
        value: [{ ...VALID_INPUT, cancelledAt: NOW.toISOString() }],
      });
      expect(existing[0]).not.toHaveProperty("cancelledAt");
    });

    it("is idempotent when cancelling an already-cancelled window", () => {
      const existing = [{ ...VALID_INPUT, cancelledAt: "2026-12-18T08:00:00.000Z" }];

      expect(cancelWindow(existing, VALID_INPUT.id, NOW)).toEqual({
        ok: true,
        value: existing,
      });
    });
  });

  describe("publicWindows", () => {
    it("returns only active and upcoming windows, sorted by start time", () => {
      const windows = [
        makeWindow("late", "2026-12-19T11:00:00.000Z", "2026-12-19T12:00:00.000Z"),
        makeWindow("expired", "2026-12-19T06:00:00.000Z", "2026-12-19T07:00:00.000Z"),
        makeWindow("active", "2026-12-19T07:00:00.000Z", "2026-12-19T09:00:00.000Z"),
        makeWindow("cancelled", "2026-12-19T09:30:00.000Z", "2026-12-19T10:00:00.000Z", {
          cancelledAt: "2026-12-19T07:30:00.000Z",
        }),
        makeWindow("early", "2026-12-19T10:00:00.000Z", "2026-12-19T10:30:00.000Z"),
      ];

      expect(publicWindows(windows, NOW).map(({ id, status }) => [id, status])).toEqual([
        ["active", "active"],
        ["early", "upcoming"],
        ["late", "upcoming"],
      ]);
    });
  });

  describe("maintenance mode", () => {
    it("reads a truthy environment override without consulting the database flag", async () => {
      process.env.MAINTENANCE = " TRUE ";

      expect(isMaintenanceModeFromEnv()).toBe(true);
      await expect(isMaintenanceMode()).resolves.toBe(true);
      expect(isFeatureEnabled).not.toHaveBeenCalled();
    });

    it("falls back to the maintenance feature flag when the env override is off", async () => {
      process.env.MAINTENANCE = "false";
      vi.mocked(isFeatureEnabled).mockResolvedValue(true);

      await expect(isMaintenanceMode()).resolves.toBe(true);
      expect(isFeatureEnabled).toHaveBeenCalledWith("maintenance_mode");
    });

    it("fails open when the feature flag cannot be read", async () => {
      vi.mocked(isFeatureEnabled).mockRejectedValue(new Error("database unavailable"));

      await expect(isMaintenanceMode()).resolves.toBe(false);
    });
  });

  describe("maintenance bypass paths", () => {
    it("declares only the intended bypass prefixes", () => {
      expect(MAINTENANCE_BYPASS_PREFIXES).toEqual([
        "/api/auth",
        "/api/webhooks",
        "/api/health",
        "/api/check",
      ]);
    });

    it("accepts exact prefixes and their path segments", () => {
      expect(isMaintenanceBypassPath("/api/health")).toBe(true);
      expect(isMaintenanceBypassPath("/api/health/live")).toBe(true);
      expect(isMaintenanceBypassPath("/api/webhooks/github-org-membership")).toBe(true);
    });

    it("does not bypass lookalike path names during maintenance", () => {
      process.env.MAINTENANCE = "true";

      expect(isMaintenanceBypassPath("/api/healthz-evil")).toBe(false);
      expect(shouldBlockForMaintenance("POST", "/api/healthz-evil")).toBe(true);
      expect(shouldBlockForMaintenance("POST", "/api/health/live")).toBe(false);
    });
  });
});
