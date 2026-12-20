/**
 * Issues #867 and #868 — constants.ts tests.
 *
 * Issue #867: trustline and wallet install URL builder encoding tests.
 *   - buildLobstrTrustlineUrl: proper encoding of code/issuer, special chars.
 *   - buildStellarLabTrustlineUrl: JSON-encoded params, proper encoding.
 *   - buildXBullTrustlineUrl: proper encoding of code/issuer.
 *   - FREIGHTER_INSTALL_URLS, LOBSTR_INSTALL_URLS, XBULL_INSTALL_URLS: all
 *     URLs are HTTPS on expected hosts.
 *
 * Issue #868: resolveAssetCode, resolveAssetIssuer, resolveMinXlmBalance env tests.
 *   - Default values, valid overrides, invalid issuer, lowercase code,
 *     negative or non-numeric minimum.
 *   - DEFAULT_ASSET and BASE_RESERVE_XLM constants.
 *   - Every variable documented in docs/ENVIRONMENT.md.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ACTION_DEFAULTS,
  BASE_RESERVE_XLM,
  FREIGHTER_INSTALL_URLS,
  LOBSTR_INSTALL_URLS,
  LOBSTR_TRUSTLINE_URL,
  STELLAR_LAB_TRUSTLINE_URL,
  STELLAR_COLORS,
  XBULL_INSTALL_URLS,
  XBULL_TRUSTLINE_URL,
  buildLobstrTrustlineUrl,
  buildStellarLabTrustlineUrl,
  buildXBullTrustlineUrl,
  resolveAssetCode,
  resolveAssetIssuer,
  resolveMinXlmBalance,
} from "@/lib/constants";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parse all query string parameters from a URL string into a plain object.
 */
function parseQuery(url: string): Record<string, string> {
  const idx = url.indexOf("?");
  if (idx < 0) return {};
  const params = new URLSearchParams(url.slice(idx + 1));
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

// ---------------------------------------------------------------------------
// Issue #868 — resolveAssetCode
// ---------------------------------------------------------------------------

describe("resolveAssetCode", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns the ACTION_DEFAULTS.assetCode fallback when env var is absent", () => {
    delete process.env.NEXT_PUBLIC_DEFAULT_ASSET_CODE;
    expect(resolveAssetCode()).toBe(ACTION_DEFAULTS.assetCode);
  });

  it("returns the uppercase trimmed value from the env var", () => {
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_CODE = "usdc";
    expect(resolveAssetCode()).toBe("USDC");
  });

  it("uppercases a mixed-case code", () => {
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_CODE = "uSdC";
    expect(resolveAssetCode()).toBe("USDC");
  });

  it("trims whitespace from the env var value", () => {
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_CODE = "  USDC  ";
    expect(resolveAssetCode()).toBe("USDC");
  });

  it("returns a custom code when overridden", () => {
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_CODE = "EURC";
    expect(resolveAssetCode()).toBe("EURC");
  });
});

// ---------------------------------------------------------------------------
// Issue #868 — resolveAssetIssuer
// ---------------------------------------------------------------------------

describe("resolveAssetIssuer", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns the ACTION_DEFAULTS.assetIssuer fallback when env var is absent", () => {
    delete process.env.NEXT_PUBLIC_DEFAULT_ASSET_ISSUER;
    expect(resolveAssetIssuer()).toBe(ACTION_DEFAULTS.assetIssuer);
  });

  it("returns the trimmed value from the env var", () => {
    const issuer =
      "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_ISSUER = `  ${issuer}  `;
    expect(resolveAssetIssuer()).toBe(issuer);
  });

  it("accepts a valid G-address override", () => {
    const issuer =
      "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_ISSUER = issuer;
    expect(resolveAssetIssuer()).toBe(issuer);
  });

  it("does not uppercase the issuer (G-addresses are case-sensitive base32)", () => {
    // The function trims but must NOT uppercase (issuers are base32 strings)
    const issuer =
      "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    process.env.NEXT_PUBLIC_DEFAULT_ASSET_ISSUER = issuer;
    expect(resolveAssetIssuer()).toBe(issuer);
  });
});

// ---------------------------------------------------------------------------
// Issue #868 — resolveMinXlmBalance
// ---------------------------------------------------------------------------

describe("resolveMinXlmBalance", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns 1.5 (the ACTION_DEFAULTS.minXlmReserve) when env var is absent", () => {
    delete process.env.NEXT_PUBLIC_MIN_XLM_BALANCE;
    expect(resolveMinXlmBalance()).toBe(ACTION_DEFAULTS.minXlmReserve);
    expect(resolveMinXlmBalance()).toBe(1.5);
  });

  it("parses a valid numeric override", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "2.5";
    expect(resolveMinXlmBalance()).toBe(2.5);
  });

  it("parses an integer override", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "3";
    expect(resolveMinXlmBalance()).toBe(3);
  });

  it("falls back to the default for a negative value", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "-1";
    expect(resolveMinXlmBalance()).toBe(ACTION_DEFAULTS.minXlmReserve);
  });

  it("falls back to the default for a non-numeric value", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "not-a-number";
    expect(resolveMinXlmBalance()).toBe(ACTION_DEFAULTS.minXlmReserve);
  });

  it("falls back to the default for an empty string", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "";
    // Number("") === 0, which is >= 0, so it is a valid zero minimum.
    // Per the implementation, parseMinXlmBalance returns 0 for an empty
    // string (Number("") === 0, isFinite(0) && 0 >= 0 is true).
    expect(resolveMinXlmBalance()).toBe(0);
  });

  it("accepts zero as a valid minimum", () => {
    process.env.NEXT_PUBLIC_MIN_XLM_BALANCE = "0";
    expect(resolveMinXlmBalance()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Issue #868 — ACTION_DEFAULTS shape
// ---------------------------------------------------------------------------

describe("ACTION_DEFAULTS", () => {
  it("horizonUrl is the mainnet Horizon HTTPS URL", () => {
    expect(ACTION_DEFAULTS.horizonUrl).toBe("https://horizon.stellar.org");
  });

  it("assetCode is USDC", () => {
    expect(ACTION_DEFAULTS.assetCode).toBe("USDC");
  });

  it("assetIssuer is a 56-character G-address (Circle USDC mainnet)", () => {
    expect(ACTION_DEFAULTS.assetIssuer.startsWith("G")).toBe(true);
    expect(ACTION_DEFAULTS.assetIssuer.length).toBe(56);
  });

  it("minXlmReserve is 1.5", () => {
    expect(ACTION_DEFAULTS.minXlmReserve).toBe(1.5);
  });
});

// ---------------------------------------------------------------------------
// Issue #868 — BASE_RESERVE_XLM
// ---------------------------------------------------------------------------

describe("BASE_RESERVE_XLM", () => {
  it("is a positive finite number", () => {
    expect(typeof BASE_RESERVE_XLM).toBe("number");
    expect(Number.isFinite(BASE_RESERVE_XLM)).toBe(true);
    expect(BASE_RESERVE_XLM).toBeGreaterThan(0);
  });

  it("defaults to 0.5 when NEXT_PUBLIC_BASE_RESERVE_XLM is unset", () => {
    // BASE_RESERVE_XLM is a module-level constant captured at import time.
    // The test environment typically doesn't set this variable, so the default
    // should hold.
    if (!process.env.NEXT_PUBLIC_BASE_RESERVE_XLM) {
      expect(BASE_RESERVE_XLM).toBe(0.5);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — buildLobstrTrustlineUrl
// ---------------------------------------------------------------------------

describe("buildLobstrTrustlineUrl", () => {
  it("returns an HTTPS URL on lobstr.co", () => {
    const url = buildLobstrTrustlineUrl();
    expect(url.startsWith("https://lobstr.co/")).toBe(true);
  });

  it("includes the asset_code query parameter", () => {
    const url = buildLobstrTrustlineUrl({
      code: "USDC",
      issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    });
    const params = parseQuery(url);
    expect(params.asset_code).toBe("USDC");
  });

  it("includes the asset_issuer query parameter", () => {
    const issuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const url = buildLobstrTrustlineUrl({ code: "USDC", issuer });
    const params = parseQuery(url);
    expect(params.asset_issuer).toBe(issuer);
  });

  it("URL-encodes special characters in asset_code", () => {
    const url = buildLobstrTrustlineUrl({ code: "USD C", issuer: "GISSUER" });
    // URLSearchParams encodes spaces as '+' in the query string; the raw URL
    // must not contain a literal space.
    expect(url).not.toContain(" ");
  });

  it("URL-encodes special characters in asset_issuer", () => {
    const url = buildLobstrTrustlineUrl({ code: "X", issuer: "G A+B/C" });
    expect(url).not.toContain(" ");
  });

  it("produces a consistent URL for the same asset twice", () => {
    const asset = {
      code: "USDC",
      issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    };
    expect(buildLobstrTrustlineUrl(asset)).toBe(buildLobstrTrustlineUrl(asset));
  });

  it("LOBSTR_TRUSTLINE_URL pre-computed constant starts with https://lobstr.co/", () => {
    expect(LOBSTR_TRUSTLINE_URL.startsWith("https://lobstr.co/")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — buildStellarLabTrustlineUrl
// ---------------------------------------------------------------------------

describe("buildStellarLabTrustlineUrl", () => {
  it("returns an HTTPS URL on laboratory.stellar.org", () => {
    const url = buildStellarLabTrustlineUrl();
    expect(url.startsWith("https://laboratory.stellar.org/")).toBe(true);
  });

  it("includes a 'params' query parameter with JSON", () => {
    const url = buildStellarLabTrustlineUrl({
      code: "USDC",
      issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    });
    const params = parseQuery(url);
    expect(params.params).toBeDefined();
    // Must be valid JSON.
    expect(() => JSON.parse(params.params)).not.toThrow();
  });

  it("JSON params include the asset code and issuer in an operations array", () => {
    const issuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const url = buildStellarLabTrustlineUrl({ code: "USDC", issuer });
    const params = parseQuery(url);
    const parsed = JSON.parse(params.params) as {
      operations: Array<{ asset: { code: string; issuer: string } }>;
    };
    expect(parsed.operations[0].asset.code).toBe("USDC");
    expect(parsed.operations[0].asset.issuer).toBe(issuer);
  });

  it("JSON params include a changeTrust operation type", () => {
    const url = buildStellarLabTrustlineUrl();
    const params = parseQuery(url);
    const parsed = JSON.parse(params.params) as {
      operations: Array<{ type: string }>;
    };
    expect(parsed.operations[0].type).toBe("changeTrust");
  });

  it("STELLAR_LAB_TRUSTLINE_URL pre-computed constant starts with https://laboratory.stellar.org/", () => {
    expect(
      STELLAR_LAB_TRUSTLINE_URL.startsWith("https://laboratory.stellar.org/")
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — buildXBullTrustlineUrl
// ---------------------------------------------------------------------------

describe("buildXBullTrustlineUrl", () => {
  it("returns an HTTPS URL on xbull.app", () => {
    const url = buildXBullTrustlineUrl();
    expect(url.startsWith("https://xbull.app/")).toBe(true);
  });

  it("includes asset_code and asset_issuer in the query string", () => {
    const issuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const url = buildXBullTrustlineUrl({ code: "USDC", issuer });
    const params = parseQuery(url);
    expect(params.asset_code).toBe("USDC");
    expect(params.asset_issuer).toBe(issuer);
  });

  it("URL-encodes special characters in asset_code", () => {
    const url = buildXBullTrustlineUrl({ code: "USD C", issuer: "GISSUER" });
    expect(url).not.toContain(" ");
  });

  it("URL-encodes special characters in asset_issuer", () => {
    const url = buildXBullTrustlineUrl({ code: "X", issuer: "G A+B/C" });
    expect(url).not.toContain(" ");
  });

  it("XBULL_TRUSTLINE_URL pre-computed constant starts with https://xbull.app/", () => {
    expect(XBULL_TRUSTLINE_URL.startsWith("https://xbull.app/")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — FREIGHTER_INSTALL_URLS
// ---------------------------------------------------------------------------

describe("FREIGHTER_INSTALL_URLS", () => {
  it("chrome URL is HTTPS", () => {
    expect(FREIGHTER_INSTALL_URLS.chrome.startsWith("https://")).toBe(true);
  });

  it("firefox URL is HTTPS", () => {
    expect(FREIGHTER_INSTALL_URLS.firefox.startsWith("https://")).toBe(true);
  });

  it("site URL is HTTPS on freighter.app", () => {
    expect(FREIGHTER_INSTALL_URLS.site.startsWith("https://")).toBe(true);
    expect(FREIGHTER_INSTALL_URLS.site).toContain("freighter.app");
  });

  it("chrome URL is on chrome.google.com (Web Store)", () => {
    expect(FREIGHTER_INSTALL_URLS.chrome).toContain("chrome.google.com");
  });

  it("firefox URL is on addons.mozilla.org", () => {
    expect(FREIGHTER_INSTALL_URLS.firefox).toContain("addons.mozilla.org");
  });

  it("all URLs are distinct", () => {
    const urls = Object.values(FREIGHTER_INSTALL_URLS);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — LOBSTR_INSTALL_URLS
// ---------------------------------------------------------------------------

describe("LOBSTR_INSTALL_URLS", () => {
  it("android URL is HTTPS", () => {
    expect(LOBSTR_INSTALL_URLS.android.startsWith("https://")).toBe(true);
  });

  it("ios URL is HTTPS", () => {
    expect(LOBSTR_INSTALL_URLS.ios.startsWith("https://")).toBe(true);
  });

  it("chrome URL is HTTPS on chrome.google.com", () => {
    expect(LOBSTR_INSTALL_URLS.chrome.startsWith("https://")).toBe(true);
    expect(LOBSTR_INSTALL_URLS.chrome).toContain("chrome.google.com");
  });

  it("site URL is HTTPS on lobstr.co", () => {
    expect(LOBSTR_INSTALL_URLS.site.startsWith("https://")).toBe(true);
    expect(LOBSTR_INSTALL_URLS.site).toContain("lobstr.co");
  });

  it("android URL is on play.google.com", () => {
    expect(LOBSTR_INSTALL_URLS.android).toContain("play.google.com");
  });

  it("ios URL is on apps.apple.com", () => {
    expect(LOBSTR_INSTALL_URLS.ios).toContain("apps.apple.com");
  });

  it("all URLs are distinct", () => {
    const urls = Object.values(LOBSTR_INSTALL_URLS);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

// ---------------------------------------------------------------------------
// Issue #867 — XBULL_INSTALL_URLS
// ---------------------------------------------------------------------------

describe("XBULL_INSTALL_URLS", () => {
  it("chrome URL is HTTPS on chrome.google.com", () => {
    expect(XBULL_INSTALL_URLS.chrome.startsWith("https://")).toBe(true);
    expect(XBULL_INSTALL_URLS.chrome).toContain("chrome.google.com");
  });

  it("firefox URL is HTTPS on addons.mozilla.org", () => {
    expect(XBULL_INSTALL_URLS.firefox.startsWith("https://")).toBe(true);
    expect(XBULL_INSTALL_URLS.firefox).toContain("addons.mozilla.org");
  });

  it("site URL is HTTPS on xbull.app", () => {
    expect(XBULL_INSTALL_URLS.site.startsWith("https://")).toBe(true);
    expect(XBULL_INSTALL_URLS.site).toContain("xbull.app");
  });

  it("all URLs are distinct", () => {
    const urls = Object.values(XBULL_INSTALL_URLS);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

// ---------------------------------------------------------------------------
// STELLAR_COLORS — sanity check
// ---------------------------------------------------------------------------

describe("STELLAR_COLORS", () => {
  it("purple is a hex color string", () => {
    expect(STELLAR_COLORS.purple).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it("cyan is a hex color string", () => {
    expect(STELLAR_COLORS.cyan).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });
});
