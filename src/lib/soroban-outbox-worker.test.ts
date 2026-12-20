import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    sorobanOutbox: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock("@/lib/soroban-register", () => ({
  mirrorRegistrationToSoroban: vi.fn(),
}));

vi.mock("@/lib/audit", () => ({
  recordAuditLog: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import { mirrorRegistrationToSoroban } from "@/lib/soroban-register";
import { recordAuditLog } from "@/lib/audit";
import {
  computeOutboxRetryDelayMs,
  enqueueSorobanMirror,
  getSorobanOutboxMetrics,
  listSorobanOutboxDeadLetters,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_CEILING_MS,
  OUTBOX_RETRY_FACTOR,
  processSorobanOutbox,
  replayFailedSorobanOutboxEntry,
  tickSorobanOutboxWorker,
} from "./soroban-outbox-worker";
import {
  enqueueSorobanOutbox,
  setSorobanOutboxSink,
  clearSorobanOutbox,
  getSorobanOutboxEntry,
  listSorobanOutbox,
  SOROBAN_OUTBOX_REASON_CODES,
} from "./soroban-outbox";

describe("Soroban Outbox Worker (Issue #199)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.sorobanOutbox.updateMany).mockResolvedValue({ count: 1 });
    setSorobanOutboxSink(null);
    clearSorobanOutbox();
  });

  afterEach(() => {
    setSorobanOutboxSink(null);
    clearSorobanOutbox();
  });

  it("processes pending outbox records and marks them completed on success", async () => {
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([
      {
        id: "outbox-1",
        maintainerOrgId: "default",
        action: "register",
        payload: { stellarAddress: "G123", githubUsername: "user1", registrationId: "reg-1" },
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as never);

    vi.mocked(mirrorRegistrationToSoroban).mockResolvedValueOnce({
      success: true,
      txHash: "0xhash",
      errors: [],
    });

    const result = await processSorobanOutbox();

    expect(result.processedCount).toBe(1);
    expect(result.successCount).toBe(1);
    expect(prisma.sorobanOutbox.update).toHaveBeenCalledWith({
      where: { id: "outbox-1" },
      data: expect.objectContaining({ status: "COMPLETED" }),
    });
  });

  it("updates attempts with exponential backoff on failure and marks FAILED when max attempts exceeded", async () => {
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([
      {
        id: "outbox-2",
        maintainerOrgId: "default",
        action: "register",
        payload: { stellarAddress: "G123", githubUsername: "user2", registrationId: "reg-2" },
        status: "PENDING",
        attempts: 4,
        maxAttempts: 5,
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as never);

    vi.mocked(mirrorRegistrationToSoroban).mockResolvedValueOnce({
      success: false,
      errors: ["RPC Timeout"],
    });

    const result = await processSorobanOutbox({ maxAttempts: 5 });

    expect(result.failedCount).toBe(1);
    expect(prisma.sorobanOutbox.update).toHaveBeenCalledWith({
      where: { id: "outbox-2" },
      data: expect.objectContaining({ status: "FAILED", attempts: 5 }),
    });

    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "soroban_outbox_exhausted",
        targetId: "outbox-2",
      })
    );
  });

  it("lists only failed outbox metadata for the requested maintainer org", async () => {
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([
      {
        id: "outbox-failed-1",
        action: "register",
        attempts: 5,
        lastError: "RPC timeout",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as never);

    const items = await listSorobanOutboxDeadLetters("org-1", 20);

    expect(prisma.sorobanOutbox.findMany).toHaveBeenCalledWith({
      where: { maintainerOrgId: "org-1", status: "FAILED" },
      select: {
        id: true,
        action: true,
        attempts: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: "desc" },
      take: 20,
    });
    expect(items[0]).not.toHaveProperty("payload");
  });

  it("atomically resets a failed item for replay within the requested org", async () => {
    vi.mocked(prisma.sorobanOutbox.findFirst).mockResolvedValueOnce({
      id: "outbox-failed-1",
      action: "register",
      attempts: 5,
    } as any);

    const item = await replayFailedSorobanOutboxEntry(
      "outbox-failed-1",
      "org-1"
    );

    expect(item).toEqual({
      id: "outbox-failed-1",
      action: "register",
      previousAttempts: 5,
    });
    expect(prisma.sorobanOutbox.updateMany).toHaveBeenCalledWith({
      where: {
        id: "outbox-failed-1",
        maintainerOrgId: "org-1",
        status: "FAILED",
      },
      data: expect.objectContaining({
        status: "PENDING",
        attempts: 0,
        lastError: null,
      }),
    });
  });

  it("does not replay items that are missing, non-failed, or outside the org", async () => {
    vi.mocked(prisma.sorobanOutbox.findFirst).mockResolvedValueOnce(null);

    await expect(
      replayFailedSorobanOutboxEntry("outbox-other-org", "org-1")
    ).resolves.toBeNull();
    expect(prisma.sorobanOutbox.updateMany).not.toHaveBeenCalled();
  });
});

describe("Unified Outbox Adapter (Issue #488)", () => {
  it("routes production enqueue through Prisma create", async () => {
    vi.mocked(prisma.sorobanOutbox.create).mockResolvedValueOnce({
      id: "outbox-test-1",
      maintainerOrgId: "org-1",
      action: "register",
      payload: { stellarAddress: "G1", githubUsername: "u1", registrationId: "r1" },
      status: "PENDING",
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const result = await enqueueSorobanOutbox(
      {
        stellarAddress: "G1",
        githubUsername: "u1",
        registrationId: "r1",
      },
      {
        maintainerOrgId: "org-1",
        action: "register",
      }
    );

    expect(prisma.sorobanOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        maintainerOrgId: "org-1",
        action: "register",
        status: "PENDING",
      }),
    });
    expect(result.id).toBe("outbox-test-1");
  });

  it("runs in-memory via test sink when setSorobanOutboxSink is configured", async () => {
    // Capture the observed status eagerly: the sink receives the live entry
    // object, which the adapter marks COMPLETED after delivery resolves.
    const observedStatuses: unknown[] = [];
    const sinkMock = vi.fn(async (entry: { status: unknown }) => {
      observedStatuses.push(entry.status);
    });
    setSorobanOutboxSink(sinkMock);

    const payload = { stellarAddress: "G2", githubUsername: "u2", registrationId: "r2" };
    const entry = await enqueueSorobanOutbox(payload, { idempotencyKey: "idem-1" });

    expect(sinkMock).toHaveBeenCalledTimes(1);
    // The sink observed the entry as-enqueued (PENDING)...
    expect(observedStatuses).toEqual(["PENDING"]);
    // ...while the stored entry advanced to COMPLETED after delivery.
    expect(entry.status).toBe("COMPLETED");
    expect(getSorobanOutboxEntry("idem-1")?.status).toBe("COMPLETED");
  });

  it("marks rows failed and increments attempts when sink callback throws", async () => {
    const sinkError = new Error("Sink delivery failure");
    setSorobanOutboxSink(vi.fn().mockRejectedValue(sinkError));

    await expect(
      enqueueSorobanOutbox({ test: 123 }, { idempotencyKey: "fail-1" })
    ).rejects.toThrow("Sink delivery failure");

    const entry = getSorobanOutboxEntry("fail-1");
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("FAILED");
    expect(entry?.attempts).toBe(1);
    expect(entry?.lastError).toBe("Sink delivery failure");
  });

  it("clears in-memory outbox state without leaving stale Map entries across tests", () => {
    setSorobanOutboxSink(null);
    clearSorobanOutbox();
    expect(listSorobanOutbox()).toHaveLength(0);
  });
});

describe("Soroban Outbox Worker Concurrency & Leases (Issue #793)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers each pending row exactly once when multiple workers race concurrently", async () => {
    interface Row {
      id: string;
      maintainerOrgId: string;
      action: string;
      payload: { stellarAddress: string; githubUsername: string; registrationId: string };
      status: string;
      attempts: number;
      maxAttempts: number;
      lastError: string | null;
      nextAttemptAt: Date;
      createdAt: Date;
      updatedAt: Date;
    }

    const baseTime = new Date("2026-01-01T00:00:00.000Z");
    const rows = new Map<string, Row>();
    for (let i = 0; i < 12; i++) {
      const id = `outbox-race-${i}`;
      rows.set(id, {
        id,
        maintainerOrgId: "org-1",
        action: "register",
        payload: {
          stellarAddress: `GADDR${i}`,
          githubUsername: `user-${i}`,
          registrationId: `reg-${i}`,
        },
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        lastError: null,
        nextAttemptAt: new Date(baseTime.getTime() - 1000),
        createdAt: new Date(baseTime.getTime() + i),
        updatedAt: baseTime,
      });
    }

    vi.mocked(prisma.sorobanOutbox.findMany).mockImplementation((async () => {
      const now = Date.now();
      return Array.from(rows.values()).filter(
        (r) =>
          (r.status === "PENDING" || r.status === "PROCESSING") &&
          r.nextAttemptAt.getTime() <= now,
      );
    }) as never);

    vi.mocked(prisma.sorobanOutbox.updateMany).mockImplementation((async ({
      where,
      data,
    }: {
      where: { id: string; status?: string; nextAttemptAt?: { lte?: Date | string } };
      data: { status?: string; nextAttemptAt?: Date | string; updatedAt?: Date | string };
    }) => {
      const row = rows.get(where.id);
      if (!row) return { count: 0 };
      if (where.status && row.status !== where.status) return { count: 0 };
      if (
        where.nextAttemptAt?.lte &&
        row.nextAttemptAt.getTime() > new Date(where.nextAttemptAt.lte).getTime()
      ) {
        return { count: 0 };
      }
      if (data.status) row.status = data.status;
      if (data.nextAttemptAt) row.nextAttemptAt = new Date(data.nextAttemptAt);
      if (data.updatedAt) row.updatedAt = new Date(data.updatedAt);
      return { count: 1 };
    }) as never);

    vi.mocked(prisma.sorobanOutbox.update).mockImplementation((async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<Row>;
    }) => {
      const row = rows.get(where.id)!;
      Object.assign(row, data);
      return row;
    }) as never);

    const deliveredRegistrations: string[] = [];
    vi.mocked(mirrorRegistrationToSoroban).mockImplementation(async (payload) => {
      await Promise.resolve();
      deliveredRegistrations.push(payload.registrationId);
      return { success: true, txHash: "0xtx", errors: [] };
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        processSorobanOutbox({
          workerId: `worker-${i}`,
          batchSize: 12,
          leaseMs: 30_000,
        }),
      ),
    );

    const totalProcessed = results.reduce((sum, r) => sum + r.processedCount, 0);
    const totalSuccess = results.reduce((sum, r) => sum + r.successCount, 0);

    expect(totalProcessed).toBe(12);
    expect(totalSuccess).toBe(12);
    expect(deliveredRegistrations).toHaveLength(12);
    expect(new Set(deliveredRegistrations).size).toBe(12);
    for (const row of rows.values()) {
      expect(row.status).toBe("COMPLETED");
    }
  });

  it("reclaims an expired PROCESSING lease and skips finalizing when a slow worker's lease expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const expiredProcessingRow = {
      id: "outbox-expired",
      maintainerOrgId: "org-1",
      action: "register",
      payload: { stellarAddress: "G1", githubUsername: "u1", registrationId: "r1" },
      status: "PROCESSING",
      attempts: 0,
      maxAttempts: 5,
      lastError: null,
      nextAttemptAt: new Date("2025-12-31T23:59:00.000Z"),
      createdAt: new Date("2025-12-31T23:58:00.000Z"),
      updatedAt: new Date("2025-12-31T23:58:00.000Z"),
    };

    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([expiredProcessingRow] as never);
    vi.mocked(prisma.sorobanOutbox.updateMany).mockResolvedValueOnce({ count: 1 });
    vi.mocked(mirrorRegistrationToSoroban).mockImplementationOnce(async () => {
      // Simulate worker stalling past its 5s lease before delivery finishes.
      vi.setSystemTime(new Date("2026-01-01T00:00:06.000Z"));
      return { success: true, txHash: "0xlate", errors: [] };
    });

    const result = await processSorobanOutbox({
      workerId: "slow-worker",
      leaseMs: 5_000,
    });

    expect(result).toEqual({
      processedCount: 1,
      successCount: 0,
      failedCount: 0,
    });
    // Fencing check prevented the expired worker from clobbering the DB row.
    expect(prisma.sorobanOutbox.update).not.toHaveBeenCalled();
  });

  it("releases a claimed row cleanly if aborted mid-flight before delivery", async () => {
    const controller = new AbortController();
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([
      {
        id: "outbox-abort",
        maintainerOrgId: "org-1",
        action: "register",
        payload: { stellarAddress: "G1", githubUsername: "u1", registrationId: "r1" },
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        lastError: null,
        nextAttemptAt: new Date(Date.now() - 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as never);
    vi.mocked(prisma.sorobanOutbox.updateMany)
      .mockImplementationOnce(async () => {
        // Abort right as the claim completes (e.g. pause/freeze mid-flight).
        controller.abort();
        return { count: 1 };
      })
      .mockResolvedValueOnce({ count: 1 });

    const result = await processSorobanOutbox({
      workerId: "aborted-worker",
      signal: controller.signal,
    });

    expect(result).toEqual({ processedCount: 0, successCount: 0, failedCount: 0 });
    expect(mirrorRegistrationToSoroban).not.toHaveBeenCalled();
    expect(prisma.sorobanOutbox.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      }),
    );
  });

  it("rejects invalid leaseMs with a stable SorobanOutboxError reason code", async () => {
    await expect(
      processSorobanOutbox({ leaseMs: -100 }),
    ).rejects.toMatchObject({
      name: "SorobanOutboxError",
      code: SOROBAN_OUTBOX_REASON_CODES.INVALID_LEASE_MS,
    });
    expect(prisma.sorobanOutbox.findMany).not.toHaveBeenCalled();
  });
});


describe("computeOutboxRetryDelayMs (#885)", () => {
  const atMax = () => 0.999999;

  it("grows by OUTBOX_RETRY_FACTOR per attempt until it hits OUTBOX_RETRY_CEILING_MS", () => {
    const delays = [1, 2, 3, 4, 5, 6, 10, 50].map((n) => computeOutboxRetryDelayMs(n, () => 1));
    expect(delays).toEqual([
      OUTBOX_RETRY_BASE_MS,
      OUTBOX_RETRY_BASE_MS * OUTBOX_RETRY_FACTOR,
      OUTBOX_RETRY_BASE_MS * OUTBOX_RETRY_FACTOR ** 2,
      OUTBOX_RETRY_BASE_MS * OUTBOX_RETRY_FACTOR ** 3,
      OUTBOX_RETRY_CEILING_MS,
      OUTBOX_RETRY_CEILING_MS,
      OUTBOX_RETRY_CEILING_MS,
      OUTBOX_RETRY_CEILING_MS,
    ]);
  });

  it("applies full jitter within [0, cap] and never exceeds the ceiling", () => {
    expect(computeOutboxRetryDelayMs(3, () => 0)).toBe(0);
    expect(computeOutboxRetryDelayMs(3, () => 0.5)).toBe(16_000);
    for (let attempt = 1; attempt <= 20; attempt++) {
      const delay = computeOutboxRetryDelayMs(attempt, atMax);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(OUTBOX_RETRY_CEILING_MS);
      expect(Number.isInteger(delay)).toBe(true);
    }
  });

  it("returns 0 when no attempt has been made yet", () => {
    expect(computeOutboxRetryDelayMs(0, atMax)).toBe(0);
    expect(computeOutboxRetryDelayMs(-1, atMax)).toBe(0);
  });
});

describe("tickSorobanOutboxWorker / enqueueSorobanMirror (#885)", () => {
  const payload = (n: number) => ({
    githubUsername: `user${n}`,
    stellarAddress: `G${n}`,
    registrationId: `reg-${n}`,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // Drain anything left in the module-level queue by earlier tests.
    vi.mocked(mirrorRegistrationToSoroban).mockResolvedValue({ success: true, txHash: "h", errors: [] } as never);
    while ((await tickSorobanOutboxWorker()) !== null) {
      /* drain */
    }
    vi.mocked(mirrorRegistrationToSoroban).mockReset();
  });

  it("returns null when there is nothing to process", async () => {
    expect(await tickSorobanOutboxWorker()).toBeNull();
    expect(mirrorRegistrationToSoroban).not.toHaveBeenCalled();
  });

  it("processes exactly one job per tick, in enqueue order", async () => {
    vi.mocked(mirrorRegistrationToSoroban).mockResolvedValue({ success: true, txHash: "h", errors: [] } as never);
    const first = enqueueSorobanMirror(payload(1));
    const second = enqueueSorobanMirror(payload(2));

    expect(await tickSorobanOutboxWorker()).toBe(first);
    expect(mirrorRegistrationToSoroban).toHaveBeenCalledTimes(1);
    expect(mirrorRegistrationToSoroban).toHaveBeenLastCalledWith(payload(1));

    expect(await tickSorobanOutboxWorker()).toBe(second);
    expect(mirrorRegistrationToSoroban).toHaveBeenLastCalledWith(payload(2));
    expect(await tickSorobanOutboxWorker()).toBeNull();
  });

  it("leaves a job retryable when the submit throws or fails", async () => {
    vi.mocked(mirrorRegistrationToSoroban)
      .mockRejectedValueOnce(new Error("RPC timeout"))
      .mockResolvedValueOnce({ success: false, error: { message: "tx_bad_seq" } } as never)
      .mockResolvedValueOnce({ success: true, txHash: "h", errors: [] } as never);
    const id = enqueueSorobanMirror(payload(3));

    await expect(tickSorobanOutboxWorker()).resolves.toBe(id);
    await expect(tickSorobanOutboxWorker()).resolves.toBe(id);
    await expect(tickSorobanOutboxWorker()).resolves.toBe(id);
    expect(mirrorRegistrationToSoroban).toHaveBeenCalledTimes(3);
    expect(await tickSorobanOutboxWorker()).toBeNull();
  });
});

describe("processSorobanOutbox leasing and retry (#885)", () => {
  const row = (id: string, attempts = 0) => ({
    id,
    maintainerOrgId: "default",
    action: "register",
    payload: { stellarAddress: `G-${id}`, githubUsername: id, registrationId: `reg-${id}` },
    status: "PENDING",
    attempts,
    maxAttempts: 5,
    lastError: null,
    nextAttemptAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.sorobanOutbox.findMany).mockReset();
    vi.mocked(prisma.sorobanOutbox.updateMany).mockReset();
    vi.mocked(prisma.sorobanOutbox.update).mockReset();
    vi.mocked(mirrorRegistrationToSoroban).mockReset();
  });

  it("only delivers rows this worker successfully leased", async () => {
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([row("a"), row("b")] as never);
    // "b" was claimed by another worker between findMany and our claim.
    vi.mocked(prisma.sorobanOutbox.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    vi.mocked(mirrorRegistrationToSoroban).mockResolvedValue({ success: true, txHash: "h", errors: [] } as never);

    const result = await processSorobanOutbox({ leaseMs: 30_000 });

    expect(result).toEqual({ processedCount: 1, successCount: 1, failedCount: 0 });
    expect(mirrorRegistrationToSoroban).toHaveBeenCalledTimes(1);
    expect(mirrorRegistrationToSoroban).toHaveBeenCalledWith(
      expect.objectContaining({ registrationId: "reg-a" })
    );
    expect(prisma.sorobanOutbox.update).toHaveBeenCalledTimes(1);
    expect(prisma.sorobanOutbox.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "a" } })
    );
  });

  it("returns a thrown submit to PENDING with a backoff instead of failing it", async () => {
    vi.mocked(prisma.sorobanOutbox.findMany).mockResolvedValueOnce([row("c", 1)] as never);
    vi.mocked(prisma.sorobanOutbox.updateMany).mockResolvedValue({ count: 1 });
    vi.mocked(mirrorRegistrationToSoroban).mockRejectedValueOnce(new Error("socket hang up"));

    const before = Date.now();
    const result = await processSorobanOutbox({ maxAttempts: 5, leaseMs: 30_000 });

    expect(result).toEqual({ processedCount: 1, successCount: 0, failedCount: 0 });
    const call = vi.mocked(prisma.sorobanOutbox.update).mock.calls[0][0];
    expect(call.where).toEqual({ id: "c" });
    expect(call.data).toMatchObject({ status: "PENDING", attempts: 2 });
    expect(call.data.lastError).toContain("socket hang up");
    const next = (call.data.nextAttemptAt as Date).getTime();
    expect(next).toBeGreaterThanOrEqual(before);
    expect(next).toBeLessThanOrEqual(Date.now() + OUTBOX_RETRY_BASE_MS * OUTBOX_RETRY_FACTOR);
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("getSorobanOutboxMetrics (#885)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("counts rows per status, scoped to the maintainer org when given", async () => {
    const counts: Record<string, number> = { PENDING: 3, PROCESSING: 1, COMPLETED: 7, FAILED: 2 };
    vi.mocked(prisma.sorobanOutbox.count).mockImplementation((async (args: { where: { status?: string } }) =>
      args.where.status ? counts[args.where.status] : 13) as never);

    await expect(getSorobanOutboxMetrics("org-1")).resolves.toEqual({
      total: 13,
      pending: 3,
      processing: 1,
      completed: 7,
      failed: 2,
    });
    for (const [args] of vi.mocked(prisma.sorobanOutbox.count).mock.calls) {
      expect((args as { where: { maintainerOrgId?: string } }).where.maintainerOrgId).toBe("org-1");
    }
  });

  it("does not scope by org when none is given", async () => {
    vi.mocked(prisma.sorobanOutbox.count).mockResolvedValue(0 as never);
    await getSorobanOutboxMetrics();
    for (const [args] of vi.mocked(prisma.sorobanOutbox.count).mock.calls) {
      expect(args).not.toHaveProperty("where.maintainerOrgId");
    }
  });
});
