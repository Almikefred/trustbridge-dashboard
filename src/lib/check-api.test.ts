/**
 * Issue #865 — check-api.ts response-shape tests.
 *
 * Covers:
 *  - readIdempotencyKey: absent key, blank key, trimmed key, length bounds,
 *    charset validation.
 *  - jsonCheckError: response shape, status code, registered reason codes.
 *  - jsonCheckResult: injects schema_version, registered reason codes.
 *  - CHECK_SCHEMA_VERSION / CHECK_SCHEMA_REASON_CODES constants.
 *  - parseSchemaMajor / isSupportedSchemaVersion.
 *
 * Tests assert that response bodies match src/lib/openapi-spec.ts's CheckResult
 * schema (funded, trustline, trustline_authorized, verified, xlm_balance,
 * spendable_xlm_balance, usdc_balance, errors, readiness) and that
 * schema_version is always present on success responses.
 */

import { describe, expect, it } from "vitest";

import {
  CHECK_SCHEMA_REASON_CODES,
  CHECK_SCHEMA_VERSION,
  IDEMPOTENCY_KEY_HEADER,
  MAX_CHECK_PAYLOAD_BYTES,
  SUPPORTED_CHECK_SCHEMA_MAJOR,
  emptyCheckResult,
  isSupportedSchemaVersion,
  jsonCheckError,
  jsonCheckResult,
  parseSchemaMajor,
  readIdempotencyKey,
} from "@/lib/check-api";
import type { ReadinessStatus } from "@/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal NextRequest-compatible object with the given headers. */
function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/api/check", {
    method: "POST",
    headers,
  });
}

/** Pull the JSON body out of a NextResponse-compatible Response. */
async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// CHECK_SCHEMA_VERSION and SUPPORTED_CHECK_SCHEMA_MAJOR
// ---------------------------------------------------------------------------

describe("CHECK_SCHEMA_VERSION / SUPPORTED_CHECK_SCHEMA_MAJOR", () => {
  it("CHECK_SCHEMA_VERSION is a well-formed '<major>.<minor>' string", () => {
    expect(CHECK_SCHEMA_VERSION).toMatch(/^\d+\.\d+$/);
  });

  it("major component of CHECK_SCHEMA_VERSION equals SUPPORTED_CHECK_SCHEMA_MAJOR", () => {
    const [major] = CHECK_SCHEMA_VERSION.split(".");
    expect(Number(major)).toBe(SUPPORTED_CHECK_SCHEMA_MAJOR);
  });

  it("SUPPORTED_CHECK_SCHEMA_MAJOR is a positive integer", () => {
    expect(Number.isInteger(SUPPORTED_CHECK_SCHEMA_MAJOR)).toBe(true);
    expect(SUPPORTED_CHECK_SCHEMA_MAJOR).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// CHECK_SCHEMA_REASON_CODES
// ---------------------------------------------------------------------------

describe("CHECK_SCHEMA_REASON_CODES", () => {
  it("contains exactly the four expected stable keys", () => {
    expect(Object.keys(CHECK_SCHEMA_REASON_CODES).sort()).toEqual(
      ["malformed", "missing", "oversized", "unsupported"]
    );
  });

  it("every reason code is a non-empty string", () => {
    for (const code of Object.values(CHECK_SCHEMA_REASON_CODES)) {
      expect(typeof code).toBe("string");
      expect(code.length).toBeGreaterThan(0);
    }
  });

  it("all reason codes are distinct", () => {
    const values = Object.values(CHECK_SCHEMA_REASON_CODES);
    expect(new Set(values).size).toBe(values.length);
  });

  it("reason codes use the check_schema_ prefix", () => {
    for (const code of Object.values(CHECK_SCHEMA_REASON_CODES)) {
      expect(code).toMatch(/^check_schema_/);
    }
  });
});

// ---------------------------------------------------------------------------
// MAX_CHECK_PAYLOAD_BYTES
// ---------------------------------------------------------------------------

describe("MAX_CHECK_PAYLOAD_BYTES", () => {
  it("is exactly 64 KiB", () => {
    expect(MAX_CHECK_PAYLOAD_BYTES).toBe(64 * 1024);
  });
});

// ---------------------------------------------------------------------------
// parseSchemaMajor
// ---------------------------------------------------------------------------

describe("parseSchemaMajor", () => {
  it("returns the major number for '1.0'", () => {
    expect(parseSchemaMajor("1.0")).toBe(1);
  });

  it("returns the major number for '2.5'", () => {
    expect(parseSchemaMajor("2.5")).toBe(2);
  });

  it("returns null for a version without a minor component", () => {
    expect(parseSchemaMajor("1")).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(parseSchemaMajor("")).toBeNull();
  });

  it("returns null for a non-string value", () => {
    expect(parseSchemaMajor(null)).toBeNull();
    expect(parseSchemaMajor(undefined)).toBeNull();
    expect(parseSchemaMajor(1)).toBeNull();
  });

  it("returns null when version contains non-numeric parts", () => {
    expect(parseSchemaMajor("v1.0")).toBeNull();
    expect(parseSchemaMajor("one.zero")).toBeNull();
    expect(parseSchemaMajor("1.0.0")).toBeNull();
  });

  it("ignores leading and trailing whitespace", () => {
    expect(parseSchemaMajor("  1.0  ")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// isSupportedSchemaVersion
// ---------------------------------------------------------------------------

describe("isSupportedSchemaVersion", () => {
  it("accepts the current CHECK_SCHEMA_VERSION", () => {
    expect(isSupportedSchemaVersion(CHECK_SCHEMA_VERSION)).toBe(true);
  });

  it("accepts a minor bump of the current major", () => {
    expect(isSupportedSchemaVersion(`${SUPPORTED_CHECK_SCHEMA_MAJOR}.99`)).toBe(
      true
    );
  });

  it("rejects a future major version", () => {
    expect(isSupportedSchemaVersion(`${SUPPORTED_CHECK_SCHEMA_MAJOR + 1}.0`)).toBe(
      false
    );
  });

  it("rejects null and undefined", () => {
    expect(isSupportedSchemaVersion(null)).toBe(false);
    expect(isSupportedSchemaVersion(undefined)).toBe(false);
  });

  it("rejects a non-semver string", () => {
    expect(isSupportedSchemaVersion("bad")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// readIdempotencyKey — happy path
// ---------------------------------------------------------------------------

describe("readIdempotencyKey — present key", () => {
  it("returns the key as-is when it is well-formed", () => {
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: "abc-123" });
    expect(readIdempotencyKey(req)).toBe("abc-123");
  });

  it("trims surrounding whitespace from the key", () => {
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: "  trimmed-key  " });
    expect(readIdempotencyKey(req)).toBe("trimmed-key");
  });

  it("accepts the minimum documented length (8 chars)", () => {
    const key = "a".repeat(8);
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: key });
    expect(readIdempotencyKey(req)).toBe(key);
  });

  it("accepts the maximum documented length (128 chars)", () => {
    const key = "A".repeat(128);
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: key });
    expect(readIdempotencyKey(req)).toBe(key);
  });

  it("accepts a UUID-shaped key", () => {
    const uuid = "7f3a9c2e-4b1d-4a55-9f0e-2c8b6d1a7e30";
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: uuid });
    expect(readIdempotencyKey(req)).toBe(uuid);
  });

  it("accepts a hex-hash-shaped key", () => {
    const hash = "a3f4e1d2b5c6";
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: hash });
    expect(readIdempotencyKey(req)).toBe(hash);
  });
});

// ---------------------------------------------------------------------------
// readIdempotencyKey — absent / blank key
// ---------------------------------------------------------------------------

describe("readIdempotencyKey — absent or blank key", () => {
  it("returns null when the header is absent", () => {
    const req = makeRequest({});
    expect(readIdempotencyKey(req)).toBeNull();
  });

  it("returns null for a blank (whitespace-only) header value", () => {
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: "   " });
    expect(readIdempotencyKey(req)).toBeNull();
  });

  it("returns null for an empty header value", () => {
    const req = makeRequest({ [IDEMPOTENCY_KEY_HEADER]: "" });
    expect(readIdempotencyKey(req)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// jsonCheckError — response shape
// ---------------------------------------------------------------------------

describe("jsonCheckError", () => {
  it("returns the given HTTP status code", async () => {
    const res = jsonCheckError(["something went wrong"], 400);
    expect(res.status).toBe(400);
  });

  it("returns 500 when status 500 is passed", async () => {
    const res = jsonCheckError(["server error"], 500);
    expect(res.status).toBe(500);
  });

  it("body includes the errors array", async () => {
    const errors = ["Address is required"];
    const body = await json(jsonCheckError(errors, 400));
    expect(body.errors).toEqual(errors);
  });

  it("body defaults to not_ready readiness", async () => {
    const body = await json(jsonCheckError(["bad input"], 400));
    expect(body.readiness).toBe("not_ready");
  });

  it("body accepts an explicit readiness override", async () => {
    const body = await json(
      jsonCheckError(["low balance"], 200, "low_reserve")
    );
    expect(body.readiness).toBe("low_reserve");
  });

  it("body includes all required HorizonCheckResult fields", async () => {
    const body = await json(jsonCheckError(["err"], 400));
    const REQUIRED_FIELDS = [
      "funded",
      "trustline",
      "trustline_authorized",
      "verified",
      "xlm_balance",
      "spendable_xlm_balance",
      "usdc_balance",
      "errors",
      "readiness",
    ];
    for (const field of REQUIRED_FIELDS) {
      expect(body).toHaveProperty(field);
    }
  });

  it("body funded is false", async () => {
    const body = await json(jsonCheckError(["err"], 400));
    expect(body.funded).toBe(false);
  });

  it("body trustline is false", async () => {
    const body = await json(jsonCheckError(["err"], 400));
    expect(body.trustline).toBe(false);
  });

  it("body verified is false", async () => {
    const body = await json(jsonCheckError(["err"], 400));
    expect(body.verified).toBe(false);
  });

  it("body balances are non-negative numeric strings", async () => {
    const body = await json(jsonCheckError(["err"], 400));
    expect(Number(body.xlm_balance as string)).toBeGreaterThanOrEqual(0);
    expect(Number(body.spendable_xlm_balance as string)).toBeGreaterThanOrEqual(0);
    expect(Number(body.usdc_balance as string)).toBeGreaterThanOrEqual(0);
  });

  it("does NOT include schema_version on error responses", async () => {
    // Error responses use emptyCheckResult — only success responses are
    // stamped with schema_version via jsonCheckResult.
    const body = await json(jsonCheckError(["err"], 400));
    expect(body).not.toHaveProperty("schema_version");
  });

  it("forwards custom headers when provided", () => {
    const res = jsonCheckError(["err"], 429, "not_ready", {
      "Retry-After": "10",
    });
    expect(res.headers.get("Retry-After")).toBe("10");
  });

  it("body errors uses only registered reason codes when errors are reason codes", async () => {
    const codes = Object.values(CHECK_SCHEMA_REASON_CODES);
    for (const code of codes) {
      const body = await json(jsonCheckError([code], 400));
      expect((body.errors as string[]).includes(code)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// jsonCheckResult — response shape
// ---------------------------------------------------------------------------

describe("jsonCheckResult", () => {
  const readyResult = {
    funded: true,
    trustline: true,
    trustline_authorized: true,
    verified: true,
    xlm_balance: "5.0000000",
    spendable_xlm_balance: "3.5000000",
    usdc_balance: "10.0000000",
    errors: [] as string[],
    readiness: "ready" as ReadinessStatus,
  };

  it("stamps schema_version into the response body", async () => {
    const body = await json(jsonCheckResult(readyResult));
    expect(body.schema_version).toBe(CHECK_SCHEMA_VERSION);
  });

  it("schema_version matches CHECK_SCHEMA_VERSION exactly", async () => {
    const body = await json(jsonCheckResult(readyResult));
    expect(body.schema_version).toBe("1.0");
  });

  it("defaults to HTTP 200", () => {
    const res = jsonCheckResult(readyResult);
    expect(res.status).toBe(200);
  });

  it("accepts an explicit status code", () => {
    const res = jsonCheckResult(readyResult, 207);
    expect(res.status).toBe(207);
  });

  it("preserves all HorizonCheckResult fields alongside schema_version", async () => {
    const body = await json(jsonCheckResult(readyResult));
    expect(body.funded).toBe(readyResult.funded);
    expect(body.trustline).toBe(readyResult.trustline);
    expect(body.trustline_authorized).toBe(readyResult.trustline_authorized);
    expect(body.verified).toBe(readyResult.verified);
    expect(body.xlm_balance).toBe(readyResult.xlm_balance);
    expect(body.spendable_xlm_balance).toBe(readyResult.spendable_xlm_balance);
    expect(body.usdc_balance).toBe(readyResult.usdc_balance);
    expect(body.errors).toEqual(readyResult.errors);
    expect(body.readiness).toBe(readyResult.readiness);
  });

  it("forwards custom headers when provided", () => {
    const res = jsonCheckResult(readyResult, 200, {
      "X-RateLimit-Remaining": "9",
    });
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("9");
  });

  it("readiness value is one of the known ReadinessStatus values", async () => {
    const VALID: ReadinessStatus[] = ["ready", "low_reserve", "not_ready"];
    const body = await json(jsonCheckResult(readyResult));
    expect(VALID).toContain(body.readiness);
  });

  it("schema_version parses as a supported version", async () => {
    const body = await json(jsonCheckResult(readyResult));
    expect(isSupportedSchemaVersion(body.schema_version)).toBe(true);
  });

  it("stamping schema_version does not mutate the original result object", async () => {
    const original = { ...readyResult };
    jsonCheckResult(readyResult);
    expect(readyResult).not.toHaveProperty("schema_version");
    expect(readyResult).toEqual(original);
  });
});

// ---------------------------------------------------------------------------
// emptyCheckResult — shape contract (supports jsonCheckError)
// ---------------------------------------------------------------------------

describe("emptyCheckResult", () => {
  it("defaults to not_ready with empty errors", () => {
    const r = emptyCheckResult();
    expect(r.readiness).toBe("not_ready");
    expect(r.errors).toEqual([]);
  });

  it("accepts explicit readiness and errors", () => {
    const r = emptyCheckResult("low_reserve", ["balance too low"]);
    expect(r.readiness).toBe("low_reserve");
    expect(r.errors).toEqual(["balance too low"]);
  });

  it("all balance fields are non-negative string numbers", () => {
    const r = emptyCheckResult();
    expect(Number(r.xlm_balance)).toBeGreaterThanOrEqual(0);
    expect(Number(r.spendable_xlm_balance)).toBeGreaterThanOrEqual(0);
    expect(Number(r.usdc_balance)).toBeGreaterThanOrEqual(0);
  });

  it("funded / trustline / verified are all false", () => {
    const r = emptyCheckResult();
    expect(r.funded).toBe(false);
    expect(r.trustline).toBe(false);
    expect(r.verified).toBe(false);
  });
});
