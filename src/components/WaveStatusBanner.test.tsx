import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { WaveStatusBanner } from "@/components/WaveStatusBanner";
import type { WavePublicOverallStatus, WavePublicStatus } from "@/lib/wave-status";

const BANNER_STATES: Array<{
  overallStatus: WavePublicOverallStatus;
  heading: string;
  message: string;
}> = [
  {
    overallStatus: "ok",
    heading: "All Wave systems operational",
    message: "Wave systems are operating normally.",
  },
  {
    overallStatus: "frozen",
    heading: "Wave Freeze Window Active",
    message: "The Wave roster is frozen for payout.",
  },
  {
    overallStatus: "degraded",
    heading: "Wave Contract Sync Degraded",
    message: "Contract sync has stalled.",
  },
  {
    overallStatus: "frozen_and_degraded",
    heading: "Wave Frozen and Sync Degraded",
    message: "The roster is frozen and contract sync has stalled.",
  },
];

function makeStatus(overallStatus: WavePublicOverallStatus, message: string): WavePublicStatus {
  const isFrozen = overallStatus === "frozen" || overallStatus === "frozen_and_degraded";
  const isDegraded = overallStatus === "degraded" || overallStatus === "frozen_and_degraded";

  return {
    overallStatus,
    freeze: {
      active: isFrozen,
      reason: isFrozen ? "The Wave roster is frozen for payout." : null,
      start: null,
      end: null,
    },
    queueLag: {
      status: isDegraded ? "stalled" : "ok",
      reason: isDegraded ? "sync_stalled" : "ok",
      sinceLastSuccessMs: isDegraded ? 3_700_000 : 60_000,
      thresholdMs: 900_000,
    },
    message,
    computedAt: "2026-09-25T01:00:00.000Z",
  };
}

describe("WaveStatusBanner", () => {
  it.each(BANNER_STATES)(
    "renders the $overallStatus banner with accessible role and readable content",
    ({ overallStatus, heading, message }) => {
      render(
        <WaveStatusBanner
          status={makeStatus(overallStatus, message)}
          hideWhenOk={false}
        />
      );

      const banner = screen.getByRole("status");
      expect(banner).toHaveAttribute("aria-live", "polite");
      expect(banner).toHaveTextContent(heading);
      expect(banner).toHaveTextContent(message);
      expect(banner).toHaveAttribute("data-overall-status", overallStatus);
    }
  );

  it("hides the healthy banner by default without leaving an empty layout wrapper", () => {
    const { container } = render(
      <WaveStatusBanner
        status={makeStatus("ok", "Wave systems are operating normally.")}
      />
    );

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("can show the healthy status when hideWhenOk is false", () => {
    render(
      <WaveStatusBanner
        status={makeStatus("ok", "Wave systems are operating normally.")}
        hideWhenOk={false}
      />
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "All Wave systems operational"
    );
  });

  it("removes the healthy banner when the status recovers", () => {
    const { rerender, container } = render(
      <WaveStatusBanner
        status={makeStatus("degraded", "Contract sync has stalled.")}
      />
    );
    expect(screen.getByRole("status")).toBeInTheDocument();

    rerender(
      <WaveStatusBanner
        status={makeStatus("ok", "Wave systems are operating normally.")}
      />
    );

    expect(container).toBeEmptyDOMElement();
  });
});
