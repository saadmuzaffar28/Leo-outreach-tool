/**
 * DNS authentication diagnostics for mailbox health.
 *
 * PURE READ-ONLY LOOKUPS — this module never creates, updates or mutates DNS
 * records. It only reports what the public DNS says right now.
 *
 * INTENTIONAL LIMITATIONS (surfaced in the UI):
 *  - A "fail" here means "no qualifying record found". Most providers publish
 *    their own defaults (e.g. Google/Outlook) on other selectors, but the
 *    only DKIM selector this app can verify is the one it actually uses
 *    (DKIM_SELECTOR, overridable per-domain via LEO_DKIM_SELECTORS), so a
 *    non-default provider selector is reported as "not configured".
 *  - DNS alone proves very little about deliverability: it cannot see tenant
 *    sender policies, third-party relays, subdomain alignment choices or
 *    provider-side reputation. The mailbox health page says exactly this.
 *  - Record content is never persisted. `Error` text is trimmed to a short,
 *    stable status string ("lookup error / timed out" etc.) — never raw DNS
 *    server output.
 */

import dns from "node:dns/promises";
import { env } from "@/lib/env";

export type DnsStatus = "ok" | "fail" | "error";

export interface DnsCheck {
  record: "SPF" | "DKIM" | "DMARC" | "MX";
  status: DnsStatus;
  /** Short human explanation, e.g. "v=spf1 … found" or "No SPF record". */
  detail: string;
  /** Public hint shown in the UI when the check fails. */
  remediation: string;
}

export interface DnsResult {
  domain: string;
  checks: DnsCheck[];
  /** resolved when all four lookups returned "ok". */
  allOk: boolean;
  /** number of lookups that errored rather than deterministically failing. */
  errors: number;
}

const TIMEOUT_MS = 8_000;

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function lookupTxt(domain: string): Promise<string[]> {
  try {
    const records = await withTimeout(dns.resolveTxt(domain));
    return records.map((parts) => parts.join(""));
  } catch {
    return [];
  }
}

function selectorFor(domain: string): string {
  try {
    const map = JSON.parse(env.LEO_DKIM_SELECTORS) as Record<string, unknown>;
    const v = map[domain.toLowerCase()];
    if (typeof v === "string" && v.trim()) return v.trim();
  } catch {
    /* invalid JSON map — fall back to the default selector */
  }
  return env.DKIM_SELECTOR;
}

/**
 * Small in-process cache so repeated page views for the same domain do not
 * re-resolve on every render. Deliberately short-lived and process-local: DNS
 * records change rarely, but this must never become a source of stale
 * "healthy" claims across a long-running server.
 */
const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; result: DnsResult }>();

/** Test hook — clears the DNS cache so mocked lookups are re-run. */
export function clearDnsCache(): void {
  cache.clear();
  trackingCache.clear();
}

/**
 * Performs the four authentication lookups for a domain. Returns a "fail"
 * (record deterministically absent) vs "error" (lookup itself failed/timed
 * out) distinction so the UI can say "no record → not configured" instead of
 * pretending a network failure is a missing record.
 */
export async function checkDomainDns(domain: string): Promise<DnsResult> {
  const cacheKey = domain.trim().toLowerCase();
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;

  const trimmed = cacheKey;
  const checks: DnsCheck[] = [];
  let errors = 0;

  const finish = (label: DnsCheck["record"], status: DnsStatus, detail: string, remediation: string) => {
    if (status === "error") errors++;
    checks.push({ record: label, status, detail, remediation });
  };

  // All four lookups run concurrently so the worst-case total cost is one
  // timeout period (8s), not four.
  const selector = selectorFor(trimmed);
  const [spfTxt, dkimTxt, dmarcTxt, mx] = await Promise.all([
    lookupTxt(trimmed),
    lookupTxt(`${selector}._domainkey.${trimmed}`),
    lookupTxt(`_dmarc.${trimmed}`),
    dns.resolveMx(trimmed).catch((err) => {
      const e = err as Error;
      if (/no (M|m)x|ENODATA|ENOTFOUND/i.test(e.message)) return "NO_MX" as const;
      return "LOOKUP_ERROR" as const;
    }),
  ]);

  // --- SPF (TXT starting with v=spf1) ---
  const spf = spfTxt.find((txt) => txt.trim().toLowerCase().startsWith("v=spf1"));
  if (spf) {
    finish("SPF", "ok", `v=spf1 record present`, "Nothing to do.");
  } else {
    finish(
      "SPF",
      "fail",
      "No SPF record found",
      "Publish a TXT record for the apex domain starting with v=spf1 that authorises your sending host(s).",
    );
  }

  // --- DKIM (TXT at <selector>._domainkey.<domain> with v=DKIM1 + p=) ---
  const dkim = dkimTxt.find(
    (txt) => txt.toLowerCase().includes("v=dkim1") && txt.toLowerCase().includes("p="),
  );
  if (dkim) {
    finish("DKIM", "ok", `Selector "${selector}" published a DKIM key`, "Nothing to do.");
  } else {
    finish(
      "DKIM",
      "fail",
      `No DKIM key at "${selector}._domainkey.${trimmed}"`,
      `Publish a TXT record at ${selector}._domainkey.${trimmed} containing v=DKIM1 and a public key (p=…).`,
    );
  }

  // --- DMARC (TXT at _dmarc.<domain> with v=DMARC1) ---
  const dmarc = dmarcTxt.find((txt) => txt.trim().toLowerCase().startsWith("v=dmarc1"));
  if (dmarc) {
    finish("DMARC", "ok", "v=DMARC1 policy published", "Nothing to do.");
  } else {
    finish(
      "DMARC",
      "fail",
      "No DMARC record found",
      "Publish a TXT record at _dmarc.<domain> containing v=DMARC1 with a p= policy.",
    );
  }

  // --- MX ---
  if (mx === "NO_MX") {
    finish("MX", "fail", "No MX records", "Point an MX record at your mail provider's host before sending from this domain.");
  } else if (mx === "LOOKUP_ERROR") {
    finish("MX", "error", "MX lookup failed or timed out", "DNS lookup failed or timed out — re-check when DNS responds.");
  } else {
    finish(
      "MX",
      mx.length > 0 ? "ok" : "fail",
      mx.length > 0 ? "Mail exchanger records present" : "No MX records",
      mx.length > 0 ? "Nothing to do." : "Point an MX record at your mail provider's host before sending from this domain.",
    );
  }

  const result: DnsResult = {
    domain: trimmed,
    checks,
    allOk: checks.every((c) => c.status === "ok"),
    errors,
  };
  cache.set(cacheKey, { at: Date.now(), result });
  return result;
}

/** Stable status string, safe to display/stored — never raw DNS output. */
export function dnsStatusLabel(status: DnsStatus): string {
  switch (status) {
    case "ok":
      return "Configured";
    case "fail":
      return "Not configured";
    case "error":
      return "DNS lookup failed or timed out";
  }
}

// ---------------------------------------------------------------------------
// Tracking-domain verification (Module 4 — custom tracking subdomain)
// ---------------------------------------------------------------------------

export type TrackingDomainStatus =
  | "verified"
  | "misconfigured"
  | "missing"
  | "error"
  | "not_configured";

export interface TrackingDomainResult {
  domain: string;
  status: TrackingDomainStatus;
  /** true when the name has a CNAME or an A/AAAA record. */
  resolves: boolean;
  cname: string[];
  /** true only when HTTPS reached OUR tracking health endpoint. */
  https: boolean;
  /** The host a CNAME should point at (derived from APP_URL), for guidance. */
  expectedTarget: string | null;
  detail: string;
  remediation: string;
}

const trackingCache = new Map<string, { at: number; result: TrackingDomainResult }>();

function appHost(): string | null {
  try {
    return new URL(env.APP_URL).host;
  } catch {
    return null;
  }
}

async function httpsReachable(domain: string): Promise<boolean> {
  try {
    const res = await withTimeout(
      fetch(`https://${domain}/api/tracking/health`, {
        method: "GET",
        redirect: "follow",
        cache: "no-store",
      }),
    );
    // Only our own endpoint sets this header — a generic 200 from some other
    // host must not be mistaken for a working tracking domain.
    return res.headers.get("x-leo-tracking") === "1";
  } catch {
    return false;
  }
}

/**
 * Verifies a configured custom tracking subdomain. This makes NO DNS changes —
 * it only reports what is published and whether HTTPS actually reaches this
 * application. A domain that resolves but does not serve our endpoint is
 * "misconfigured", never "verified".
 */
export async function checkTrackingDomain(domainRaw: string): Promise<TrackingDomainResult> {
  const domain = domainRaw.trim().toLowerCase();
  const target = appHost();
  if (!domain) {
    return {
      domain: "",
      status: "not_configured",
      resolves: false,
      cname: [],
      https: false,
      expectedTarget: target,
      detail: "No tracking domain configured",
      remediation:
        "Create a subdomain (e.g. track.yourdomain.com) with a CNAME to this app, then set TRACKING_DOMAIN to it.",
    };
  }

  const hit = trackingCache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;

  let cname: string[] = [];
  let hasAddress = false;
  let lookupErrored = false;

  const [cnameResult, addressResult] = await Promise.allSettled([
    withTimeout(dns.resolveCname(domain)),
    withTimeout(dns.resolve4(domain)),
  ]);

  if (cnameResult.status === "fulfilled") {
    cname = cnameResult.value.map((v) => v.toLowerCase());
  } else if (!/ENODATA|ENOTFOUND|no data/i.test(String(cnameResult.reason))) {
    lookupErrored = true;
  }

  if (addressResult.status === "fulfilled") {
    hasAddress = addressResult.value.length > 0;
  } else if (!/ENODATA|ENOTFOUND|no data/i.test(String(addressResult.reason))) {
    lookupErrored = true;
  }

  const https = await httpsReachable(domain);
  const resolves = cname.length > 0 || hasAddress;

  let status: TrackingDomainStatus;
  let detail: string;
  let remediation: string;

  if (https) {
    status = "verified";
    detail = cname.length > 0 ? `CNAME → ${cname[0]} and HTTPS verified` : "HTTPS verified";
    remediation = "Nothing to do.";
  } else if (resolves) {
    status = "misconfigured";
    detail = "The name resolves but HTTPS did not reach this application's tracking endpoint";
    remediation = `Point the CNAME at ${target ?? "this application's host"} and make sure it serves HTTPS.`;
  } else if (lookupErrored) {
    status = "error";
    detail = "DNS lookup failed or timed out";
    remediation = "Re-check when DNS responds.";
  } else {
    status = "missing";
    detail = "No CNAME or address record found";
    remediation = `Create a CNAME from ${domain} to ${target ?? "this application's host"}, then allow DNS to propagate.`;
  }

  const result: TrackingDomainResult = {
    domain,
    status,
    resolves,
    cname,
    https,
    expectedTarget: target,
    detail,
    remediation,
  };
  trackingCache.set(domain, { at: Date.now(), result });
  return result;
}