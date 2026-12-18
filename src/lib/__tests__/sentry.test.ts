import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_DSN = process.env.NEXT_PUBLIC_SENTRY_DSN;

function resetSentryModule() {
  vi.resetModules();
}

describe("getSentryClient", () => {
  beforeEach(() => {
    resetSentryModule();
    delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  });

  afterEach(() => {
    vi.doUnmock("@sentry/nextjs");
    vi.restoreAllMocks();
    if (ORIGINAL_DSN === undefined) {
      delete process.env.NEXT_PUBLIC_SENTRY_DSN;
    } else {
      process.env.NEXT_PUBLIC_SENTRY_DSN = ORIGINAL_DSN;
    }
  });

  it("returns a safe no-op client when @sentry/nextjs cannot be resolved", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://public@example.ingest.sentry.io/1";
    vi.doMock("@sentry/nextjs", () => {
      throw new Error("Cannot find module '@sentry/nextjs'");
    });

    const { getSentryClient } = await import("../sentry");
    const client = getSentryClient();

    expect(client).toBeDefined();
    expect(typeof client.captureException).toBe("function");
    expect(() => client.captureException(new Error("boom"))).not.toThrow();
  });

  it("returns a no-op client when NEXT_PUBLIC_SENTRY_DSN is missing", async () => {
    const init = vi.fn();
    const captureException = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init, captureException }));

    const { getSentryClient } = await import("../sentry");
    const client = getSentryClient();

    expect(init).not.toHaveBeenCalled();
    expect(() => client.captureException(new Error("boom"))).not.toThrow();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns a no-op client when NEXT_PUBLIC_SENTRY_DSN is empty", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "   ";
    const init = vi.fn();
    const captureException = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init, captureException }));

    const { getSentryClient } = await import("../sentry");
    const client = getSentryClient();

    expect(init).not.toHaveBeenCalled();
    expect(() => client.captureException(new Error("boom"))).not.toThrow();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("initializes and returns the SDK client when a DSN is present", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://public@example.ingest.sentry.io/1";
    const init = vi.fn();
    const captureException = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init, captureException }));

    const { getSentryClient } = await import("../sentry");
    const client = getSentryClient();

    expect(init).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledWith(
      expect.objectContaining({ dsn: process.env.NEXT_PUBLIC_SENTRY_DSN }),
    );
    expect(typeof client.captureException).toBe("function");
    client.captureException(new Error("boom"));
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("never throws from captureException when the SDK throws", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://public@example.ingest.sentry.io/1";
    const init = vi.fn();
    const captureException = vi.fn(() => {
      throw new Error("sentry transport failure");
    });
    vi.doMock("@sentry/nextjs", () => ({ init, captureException }));

    const { getSentryClient } = await import("../sentry");
    const client = getSentryClient();

    expect(() => client.captureException(new Error("boom"))).not.toThrow();
  });
});
