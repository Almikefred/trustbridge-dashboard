import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NetworkStatusPanel } from "@/components/NetworkStatusPanel";
import type { NetworkConfig } from "@/types";

function buildConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    horizonUrl: "https://horizon.stellar.org",
    horizonNetwork: "mainnet",
    sorobanUrl: "https://soroban-testnet.stellar.org",
    sorobanNetwork: "testnet",
    sorobanContractConfigured: true,
    mismatched: true,
    actionAlignment: {
      horizonUrl: "https://horizon.stellar.org",
      assetCode: "USDC",
      assetIssuer:
        "GBBD47IF6LCC7MMEODA5SK4AZVTM6MDIEGJYDRC5CJTKJZ4OYVPMXMY6",
      minXlmBalance: 1,
      expected: {
        horizonUrl: "https://horizon.stellar.org",
        assetCode: "USDC",
        assetIssuer:
          "GBBD47IF6LCC7MMEODA5SK4AZVTM6MDIEGJYDRC5CJTKJZ4OYVPMXMY6",
        minXlmBalance: 1,
      },
      aligned: true,
      warnings: [],
    },
    warnings: [
      "Horizon is configured for mainnet (https://horizon.stellar.org) but Soroban RPC is configured for testnet (https://soroban-testnet.stellar.org). Contributor funding and Soroban events are being read from different networks.",
    ],
    ...overrides,
  };
}

describe("NetworkStatusPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders a degraded health response without treating the instance as unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "degraded", latencyMs: 42, network: "testnet" }),
      })
    );

    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: [],
        })}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("rpc-health")).toHaveAttribute("data-status", "degraded");
    });
    expect(screen.getByText(/RPC health: Degraded/i)).toBeInTheDocument();
    expect(screen.queryByTestId("rpc-health-error")).not.toBeInTheDocument();
  });

  it("announces a health endpoint 503 as unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
      })
    );

    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: [],
        })}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("rpc-health-error")).toHaveTextContent(
        "Health check failed (HTTP 503)."
      );
    });
  });

  it("shows a paused-network empty state with actionable steps when networks mismatch", () => {
    render(<NetworkStatusPanel config={buildConfig()} />);

    const pausedState = screen.getByTestId("network-paused-empty");
    expect(pausedState).toHaveTextContent(/Network paused/i);
    expect(pausedState).toHaveTextContent(
      /Horizon and Soroban RPC disagree/i
    );
    expect(pausedState).toHaveTextContent(/NEXT_PUBLIC_HORIZON_URL/i);
    expect(pausedState).toHaveTextContent(/SOROBAN_RPC_URL/i);
    expect(pausedState).toHaveTextContent(/horizon-testnet.stellar.org/i);
    expect(pausedState).toHaveTextContent(/mainnet.sorobanrpc.com/i);
    expect(
      screen.getByRole("link", { name: /Review network settings/i })
    ).toHaveAttribute("href", "/dashboard/settings");
  });

  it("shows aligned network copy when Horizon and Soroban RPC match", () => {
    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: [],
        })}
      />
    );

    expect(screen.getByText(/Network configuration/i)).toBeInTheDocument();
    expect(
      screen.queryByTestId("network-paused-empty")
    ).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Mainnet$/)).toHaveLength(2);
  });

  it("still renders non-mismatch warnings when the network is aligned", () => {
    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://soroban-testnet.stellar.org",
          sorobanNetwork: "testnet",
          mismatched: false,
          warnings: ["SOROBAN_CONTRACT_ID is not configured — the Soroban event timeline is disabled."],
        })}
      />
    );

    expect(
      screen.getByText(/SOROBAN_CONTRACT_ID is not configured/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("network-paused-empty")
    ).not.toBeInTheDocument();
  });

  it("renders healthy state with accessible status when networks match and no warnings exist", () => {
    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: [],
        })}
      />
    );

    expect(
      screen.getByRole("heading", { name: /Network configuration/i })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("alert")
    ).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Mainnet$/)).toHaveLength(2);
  });

  it("renders degraded state with accessible warning when networks match but warnings exist", () => {
    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: ["SOROBAN_CONTRACT_ID is not configured — the Soroban event timeline is disabled."],
        })}
      />
    );

    expect(
      screen.getByRole("heading", { name: /Network configuration/i })
    ).toBeInTheDocument();
    expect(
      screen.getByText(/SOROBAN_CONTRACT_ID is not configured/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("alert")
    ).not.toBeInTheDocument();
  });

  it("renders mismatch state with accessible alert role and status text", () => {
    render(<NetworkStatusPanel config={buildConfig()} />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Network paused/i);
    expect(alert).toHaveTextContent(/Horizon and Soroban RPC disagree/i);
    expect(
      screen.getByRole("heading", { name: /Network paused/i })
    ).toBeInTheDocument();
  });

  it("renders error state with accessible alert when mismatch warnings are present", () => {
    render(
      <NetworkStatusPanel
        config={buildConfig({
          warnings: [
            "Horizon is configured for mainnet (https://horizon.stellar.org) but Soroban RPC is configured for testnet (https://soroban-testnet.stellar.org). Contributor funding and Soroban events are being read from different networks.",
            "Additional configuration issue detected.",
          ],
        })}
      />
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Network paused/i);
    expect(alert).toHaveTextContent(/Horizon and Soroban RPC disagree/i);
    expect(alert).toHaveTextContent(/Additional configuration issue detected/i);
  });
});

describe("NetworkStatusPanel — read-only network selection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders static docs guidance and no switch UI or POST on aligned networks", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "ok", network: "mainnet" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <NetworkStatusPanel
        config={buildConfig({
          sorobanUrl: "https://mainnet.sorobanrpc.com",
          sorobanNetwork: "mainnet",
          mismatched: false,
          warnings: [],
        })}
      />
    );

    expect(
      screen.queryByRole("button", { name: /switch network|switch to/i })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("network-switch-confirmation")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("alertdialog", { name: /confirm network switch/i })
    ).not.toBeInTheDocument();
    expect(screen.getByText(/docs\/ENVIRONMENT\.md/i)).toHaveAttribute(
      "href",
      "https://github.com/Stellar-TrustBridge/trustbridge-dashboard/blob/main/docs/ENVIRONMENT.md"
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit | undefined)?.method ?? "GET").toBe("GET");
    }
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/api/settings/network")
      )
    ).toBe(false);
  });
});
