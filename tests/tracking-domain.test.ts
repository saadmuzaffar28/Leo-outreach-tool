/**
 * Tracking-domain verification (Module 4).
 *
 * DNS and HTTPS are both mocked so every status is deterministic. The central
 * honesty rule: a domain only reads "verified" when HTTPS actually reaches our
 * own tracking endpoint (`x-leo-tracking: 1`) — resolving DNS is not enough.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const dnsMock = vi.hoisted(() => ({
  resolveTxt: vi.fn(),
  resolveMx: vi.fn(),
  resolveCname: vi.fn(),
  resolve4: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({ default: dnsMock }));

import { checkTrackingDomain, clearDnsCache } from "@/lib/analytics/dns";

function enotfound() {
  const err = new Error("queryCname ENOTFOUND") as Error & { code: string };
  err.code = "ENOTFOUND";
  return err;
}

beforeEach(() => {
  clearDnsCache();
  dnsMock.resolveCname.mockReset();
  dnsMock.resolve4.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkTrackingDomain", () => {
  it("reports 'not configured' for an empty domain", async () => {
    const r = await checkTrackingDomain("");
    expect(r.status).toBe("not_configured");
    expect(r.https).toBe(false);
  });

  it("is 'verified' only when HTTPS reaches our tracking endpoint", async () => {
    dnsMock.resolveCname.mockResolvedValue(["app.example.com"]);
    dnsMock.resolve4.mockResolvedValue(["203.0.113.1"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204, headers: { "x-leo-tracking": "1" } })),
    );
    const r = await checkTrackingDomain("track.example.com");
    expect(r.status).toBe("verified");
    expect(r.https).toBe(true);
    expect(r.cname).toEqual(["app.example.com"]);
  });

  it("is 'misconfigured' when DNS resolves but HTTPS does not reach the app", async () => {
    dnsMock.resolveCname.mockResolvedValue(["app.example.com"]);
    dnsMock.resolve4.mockResolvedValue(["203.0.113.1"]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 200 })));
    const r = await checkTrackingDomain("track2.example.com");
    expect(r.status).toBe("misconfigured");
    expect(r.https).toBe(false);
    expect(r.resolves).toBe(true);
  });

  it("is 'missing' when the name does not resolve at all", async () => {
    dnsMock.resolveCname.mockRejectedValue(enotfound());
    dnsMock.resolve4.mockRejectedValue(enotfound());
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("ENOTFOUND"))));
    const r = await checkTrackingDomain("nope.example.com");
    expect(r.status).toBe("missing");
    expect(r.resolves).toBe(false);
  });

  it("is 'error' when the lookup itself fails unexpectedly", async () => {
    dnsMock.resolveCname.mockRejectedValue(new Error("SERVFAIL"));
    dnsMock.resolve4.mockRejectedValue(new Error("SERVFAIL"));
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("boom"))));
    const r = await checkTrackingDomain("broken.example.com");
    expect(r.status).toBe("error");
  });

  it("caches the result within the TTL", async () => {
    dnsMock.resolveCname.mockResolvedValue(["app.example.com"]);
    dnsMock.resolve4.mockResolvedValue(["203.0.113.1"]);
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 204, headers: { "x-leo-tracking": "1" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await checkTrackingDomain("cached.example.com");
    await checkTrackingDomain("cached.example.com");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
