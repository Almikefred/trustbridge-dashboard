import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildCheckResult,
  buildNotFoundCheckResult,
  computeReadiness,
  computeSpendableXlmBalance,
  computeVerified,
  getHorizonErrorMessage,
  getReadinessReasonCode,
  getReadinessTone,
  isAccountNotFoundError,
  parseXlmBalance,
  READINESS_ACTION_PARITY_TABLE,
} from "@/lib/readiness";

describe("computeReadiness", () => {
  const opts = { minimumBalance: 1 };

  it("is ready when funded, authorized trustline, and reserve met", () => {
    expect(
      computeReadiness(true, true, "5", { ...opts, authorized: true })
    ).toBe("ready");
  });

  it("is low_reserve when balance is below the minimum", () => {
    expect(
      computeReadiness(true, true, "0.5", { ...opts, authorized: true })
    ).toBe("low_reserve");
  });

  it("is not_ready when the trustline is present but unauthorized", () => {
    expect(
      computeReadiness(true, true, "5", { ...opts, authorized: false })
    ).toBe("not_ready");
  });

  it("is not_ready when unfunded or missing a trustline", () => {
    expect(computeReadiness(false, false, "0", opts)).toBe("not_ready");
    expect(computeReadiness(true, false, "5", opts)).toBe("not_ready");
  });

  it("assumes authorized when not specified (backward compatible)", () => {
    expect(computeReadiness(true, true, "5", opts)).toBe("ready");
  });

  it("falls back to the raw balance when spendableBalance is omitted", () => {
    expect(computeReadiness(true, true, "5", opts)).toBe("ready");
    expect(computeReadiness(true, true, "0.5", opts)).toBe("low_reserve");
  });

  it("is low_reserve when raw balance clears the minimum but spendable balance does not (reserve bug fix)", () => {
    // A contributor can hold plenty of raw XLM while their trustlines/offers
    // eat almost all of it via the Stellar minimum reserve — readiness must
    // key off the spendable amount, not the raw balance.
    const status = computeReadiness(true, true, "5", {
      ...opts,
      authorized: true,
      spendableBalance: "0.1",
    });
    expect(status).toBe("low_reserve");
    expect(status).not.toBe("ready");
  });

  it("is ready when spendable balance meets the minimum even if provided separately from raw balance", () => {
    expect(
      computeReadiness(true, true, "100", {
        ...opts,
        spendableBalance: "5",
      })
    ).toBe("ready");
  });
});

describe("computeSpendableXlmBalance", () => {
  it("subtracts the base account reserve (2x) when there are no subentries", () => {
    // A fresh account with no trustlines/offers/signers still locks up
    // baseReserve * 2 (the two "implicit" reserve units every account pays).
    expect(computeSpendableXlmBalance("10", { baseReserve: 0.5 })).toBe(
      "9.0000000"
    );
  });

  it("reduces spendable balance as subentries increase", () => {
    const noSubentries = computeSpendableXlmBalance("10", {
      baseReserve: 0.5,
      subentryCount: 0,
    });
    const withSubentries = computeSpendableXlmBalance("10", {
      baseReserve: 0.5,
      subentryCount: 5,
    });
    expect(Number(withSubentries)).toBeLessThan(Number(noSubentries));
    expect(withSubentries).toBe("6.5000000");
  });

  it("offsets subentries with sponsored reserves", () => {
    // Sponsored subentries don't cost the account its own reserve.
    const sponsored = computeSpendableXlmBalance("10", {
      baseReserve: 0.5,
      subentryCount: 4,
      numSponsored: 4,
    });
    expect(sponsored).toBe(computeSpendableXlmBalance("10", { baseReserve: 0.5 }));
  });

  it("floors at zero when the reserve exceeds the raw balance", () => {
    expect(
      computeSpendableXlmBalance("1", { baseReserve: 0.5, subentryCount: 10 })
    ).toBe("0.0000000");
  });

  it("subtracts selling liabilities from the spendable amount", () => {
    const withoutLiabilities = computeSpendableXlmBalance("10", {
      baseReserve: 0.5,
    });
    const withLiabilities = computeSpendableXlmBalance("10", {
      baseReserve: 0.5,
      sellingLiabilities: "3",
    });
    expect(withLiabilities).toBe("6.0000000");
    expect(Number(withLiabilities)).toBeLessThan(Number(withoutLiabilities));
  });
});

describe("computeVerified", () => {
  it("is true only when funded, trustline present, and authorized", () => {
    expect(computeVerified(true, true, true)).toBe(true);
    expect(computeVerified(true, true, false)).toBe(false);
    expect(computeVerified(true, false, true)).toBe(false);
    expect(computeVerified(false, true, true)).toBe(false);
  });
});

describe("buildCheckResult", () => {
  it("populates authorization and verified for a healthy account", () => {
    const result = buildCheckResult(true, true, "10", [], true);
    expect(result.trustline_authorized).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.readiness).toBe("ready");
  });

  it("marks an unauthorized trustline as unverified and not_ready", () => {
    const result = buildCheckResult(true, true, "10", [], false);
    expect(result.trustline_authorized).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.readiness).toBe("not_ready");
  });

  it("defaults authorization to the trustline presence", () => {
    expect(buildCheckResult(false, false, "0").trustline_authorized).toBe(false);
  });

  it("defaults spendable balance to the raw balance when not provided", () => {
    const result = buildCheckResult(true, true, "10", [], true);
    expect(result.spendable_xlm_balance).toBe("10");
  });

  it("uses the provided spendable balance for both the field and readiness", () => {
    const result = buildCheckResult(true, true, "10", [], true, "0.2");
    expect(result.spendable_xlm_balance).toBe("0.2");
    expect(result.readiness).toBe("low_reserve");
  });
});

describe("parseXlmBalance (#884)", () => {
  it.each([
    ["10.5", 10.5],
    ["0", 0],
    ["  2.0000000 ", 2],
    ["100", 100],
  ])("parses decimal balance %j", (input, expected) => {
    expect(parseXlmBalance(input)).toBe(expected);
  });

  it.each(["", "abc", "12abc", "NaN", "Infinity", "0x10", "1e3", "1.", "1,000"])(
    "treats malformed balance %j as 0",
    (input) => {
      expect(parseXlmBalance(input)).toBe(0);
    }
  );

  it("treats null/undefined from loosely typed callers as 0", () => {
    expect(parseXlmBalance(undefined as unknown as string)).toBe(0);
    expect(parseXlmBalance(null as unknown as string)).toBe(0);
  });

  it("a malformed balance never makes an otherwise-funded account ready", () => {
    const result = buildCheckResult(true, true, "9999abc", [], true, "9999abc");
    expect(result.readiness).not.toBe("ready");
  });
});

describe("getReadinessTone (#884)", () => {
  it("maps each readiness status to its tone", () => {
    expect(getReadinessTone("ready")).toBe("success");
    expect(getReadinessTone("low_reserve")).toBe("warning");
    expect(getReadinessTone("not_ready")).toBe("danger");
  });
});

describe("Horizon error classification (#884)", () => {
  it("extracts the message from Error instances and falls back otherwise", () => {
    expect(getHorizonErrorMessage(new Error("Request failed with status code 404"))).toBe(
      "Request failed with status code 404"
    );
    expect(getHorizonErrorMessage("boom")).toBe("Unknown Horizon error");
    expect(getHorizonErrorMessage(undefined)).toBe("Unknown Horizon error");
  });

  it.each([
    "Request failed with status code 404",
    "404",
    "Not Found",
    "Resource not found",
  ])("treats %j as a missing (unfunded) account", (message) => {
    expect(isAccountNotFoundError(message)).toBe(true);
  });

  it.each([
    "getaddrinfo ENOTFOUND horizon-testnet.stellar.org",
    "connect ECONNREFUSED 127.0.0.1:8000",
    "timeout of 14040ms exceeded",
    "Request failed with status code 429",
    "Request failed with status code 503",
    "Unknown Horizon error",
  ])("does not treat network/server error %j as a missing account", (message) => {
    expect(isAccountNotFoundError(message)).toBe(false);
  });

  it("buildNotFoundCheckResult reports an unfunded, not-ready account", () => {
    const result = buildNotFoundCheckResult();
    expect(result.funded).toBe(false);
    expect(result.trustline).toBe(false);
    expect(result.xlm_balance).toBe("0");
    expect(result.readiness).toBe("not_ready");
    expect(result.errors).toEqual([
      "Account not found on the Stellar network (not funded)",
    ]);
    expect(getReadinessReasonCode(result)).toBe("account_unfunded");
  });
});

describe("getReadinessReasonCode (#884)", () => {
  const ACTION_REASON_CODES = {
    fund_account: "account_unfunded",
    add_trustline: "account_no_trustline",
    await_trustline_authorization: "account_trustline_unauthorized",
    increase_reserve: "account_low_balance",
    none: "account_ready",
  } as const;

  it.each(READINESS_ACTION_PARITY_TABLE.map((row) => [row.description, row] as const))(
    "maps the %s parity row to the Action's reason code",
    (_description, row) => {
      const f = row.fields;
      const result = buildCheckResult(
        f.funded,
        f.trustline,
        f.xlm_balance,
        [],
        f.trustline_authorized,
        f.spendable_xlm_balance
      );
      expect(result.readiness).toBe(row.readiness);
      expect(getReadinessReasonCode(result)).toBe(ACTION_REASON_CODES[row.action]);
    }
  );

  it("covers every Action in the parity table", () => {
    expect(new Set(READINESS_ACTION_PARITY_TABLE.map((r) => r.action))).toEqual(
      new Set(Object.keys(ACTION_REASON_CODES))
    );
  });

  it("only returns codes documented in docs/E2E_TESTING.md", () => {
    const docs = readFileSync(path.resolve(__dirname, "../../docs/E2E_TESTING.md"), "utf8");
    for (const code of Object.values(ACTION_REASON_CODES)) {
      expect(docs).toContain(`\`${code}\``);
    }
  });
});
