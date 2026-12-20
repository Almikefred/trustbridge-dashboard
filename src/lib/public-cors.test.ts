import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { publicOptionsResponse, withPublicCors } from "@/lib/public-cors";

/**
 * Routes that are intentionally public (no session, no contributor PII) and
 * therefore allowed to use the wildcard-origin public CORS helper.
 * Keep in sync with docs/ARCHITECTURE.md → "Public CORS helper".
 */
const PUBLIC_CORS_ROUTES = [
  "actions/lookup",
  "check",
  "contract-sync",
  "health",
  "openapi.json",
  "stats",
];

const API_DIR = path.resolve(__dirname, "../app/api");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return entry === "route.ts" ? [full] : [];
  });
}

describe("withPublicCors", () => {
  it("adds the public CORS headers and keeps the response intact", async () => {
    const response = withPublicCors(
      new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      })
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "Content-Type, X-Cache-Bypass"
    );
    expect(response.headers.get("access-control-max-age")).toBe("86400");
  });

  it("never allows credentials", () => {
    const response = withPublicCors(new Response(null));
    expect(response.headers.has("access-control-allow-credentials")).toBe(false);
  });

  it("does not advertise methods on actual (non-preflight) responses", () => {
    const response = withPublicCors(new Response(null));
    expect(response.headers.has("access-control-allow-methods")).toBe(false);
  });

  it("overrides a conflicting origin set by the handler", () => {
    const response = withPublicCors(
      new Response(null, { headers: { "Access-Control-Allow-Origin": "https://evil.example" } })
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("publicOptionsResponse", () => {
  it("returns an empty 204 preflight limited to GET and OPTIONS", async () => {
    const response = publicOptionsResponse("GET, OPTIONS");

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(response.headers.get("allow")).toBe("GET, OPTIONS");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("caches the preflight for the documented 24 hours", () => {
    const response = publicOptionsResponse("GET, OPTIONS");
    expect(response.headers.get("access-control-max-age")).toBe("86400");
  });

  it("never allows credentials on the preflight", () => {
    const response = publicOptionsResponse("GET, OPTIONS");
    expect(response.headers.has("access-control-allow-credentials")).toBe(false);
  });
});

describe("public CORS route usage", () => {
  const usages = routeFiles(API_DIR)
    .filter((file) => readFileSync(file, "utf8").includes("@/lib/public-cors"))
    .map((file) => path.relative(API_DIR, path.dirname(file)).split(path.sep).join("/"))
    .sort();

  it("is only used by the allowlisted public routes", () => {
    expect(usages).toEqual([...PUBLIC_CORS_ROUTES].sort());
  });

  it("is never used by maintainer, operator or authenticated routes", () => {
    for (const route of ["contributors", "register", "settings/network", "graphql", "audit", "metrics"]) {
      expect(usages).not.toContain(route);
    }
  });

  it("preflights only expose GET/OPTIONS, except the documented public POST /api/check", () => {
    for (const route of usages) {
      const source = readFileSync(path.join(API_DIR, route, "route.ts"), "utf8");
      const methods = [...source.matchAll(/publicOptionsResponse\("([^"]+)"\)/g)].map((m) => m[1]);
      expect(methods.length).toBe(1);
      expect(methods[0]).toBe(route === "check" ? "POST, OPTIONS" : "GET, OPTIONS");
    }
  });
});
