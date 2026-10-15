/**
 * Link/click tracking — URL signing, the safe-redirect policy, HTML link
 * rewriting, and the ingestion policy (attribution, dedupe, opt-in).
 *
 * The ingestion half runs against the real throwaway Postgres because dedupe is
 * a statement about stored rows and their timestamps. The pure helpers and the
 * rewriting are asserted directly.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import { applyLinkTracking } from "@/lib/message";
import { buildMessageHtml, buildMessageText } from "@/lib/message";
import type { PrismaClient } from "@prisma/client";

// Must be set BEFORE @/lib/env is first imported (done dynamically in
// beforeAll) so the master switch is on for the ingestion tests.
process.env.LINK_TRACKING_ENABLED = "true";

let prisma: PrismaClient;
let clicks: typeof import("@/lib/analytics/clicks");

let userId: string;
let campaignId: string;
let recipientId: string;
let trackingId: string;

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  clicks = await import("@/lib/analytics/clicks");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  await prisma.emailClickEvent.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.user.deleteMany({});

  const user = await prisma.user.create({
    data: { email: `click-${Date.now()}@test.example`, name: "Click", passwordHash: "x" },
  });
  userId = user.id;
  const campaign = await prisma.campaign.create({
    data: { userId, name: "Links", status: "active", trackingEnabled: true, linkTrackingEnabled: true },
  });
  campaignId = campaign.id;
  trackingId = "clicktok_" + Math.random().toString(36).slice(2).padEnd(24, "x");
  const recipient = await prisma.campaignRecipient.create({
    data: { campaignId, recipient: "lead@example.com", status: "sent", trackingId },
  });
  recipientId = recipient.id;
});

// ---------------------------------------------------------------------------
// URL signing / safety
// ---------------------------------------------------------------------------

describe("click URL signing", () => {
  it("round-trips a destination and verifies its signature", () => {
    const dest = "https://example.com/a?b=1&c=2";
    const url = clicks.buildClickUrl("https://track.test", trackingId, dest);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(`/api/tracking/click/${trackingId}`);
    const decoded = clicks.decodeDestination(parsed.searchParams.get("u"));
    expect(decoded).toBe(dest);
    expect(
      clicks.verifyClickSignature(trackingId, decoded!, parsed.searchParams.get("s") ?? ""),
    ).toBe(true);
  });

  it("rejects a tampered destination or signature", () => {
    const dest = "https://example.com/ok";
    const sig = clicks.clickSignature(trackingId, dest);
    expect(clicks.verifyClickSignature(trackingId, "https://evil.example/", sig)).toBe(false);
    expect(clicks.verifyClickSignature(trackingId, dest, "deadbeef")).toBe(false);
    expect(clicks.verifyClickSignature(trackingId, dest, "")).toBe(false);
  });

  it("only treats absolute http(s) URLs as followable", () => {
    expect(clicks.isSafeDestination("https://example.com")).toBe(true);
    expect(clicks.isSafeDestination("http://example.com")).toBe(true);
    expect(clicks.isSafeDestination("javascript:alert(1)")).toBe(false);
    expect(clicks.isSafeDestination("data:text/html,x")).toBe(false);
    expect(clicks.isSafeDestination("mailto:a@b.com")).toBe(false);
    expect(clicks.isSafeDestination("/relative")).toBe(false);
    expect(clicks.isSafeDestination("not a url")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// HTML rewriting
// ---------------------------------------------------------------------------

describe("applyLinkTracking", () => {
  // Mirrors the real rewriter's shape: the injected URL always contains the
  // click marker, which is what makes re-application idempotent.
  const rewrite = (u: string) =>
    `https://track.test/api/tracking/click/tok?u=${encodeURIComponent(u)}`;

  it("rewrites existing anchor hrefs", () => {
    const html = `<div>hi</div><a href="https://example.com/page">Visit</a>`;
    const out = applyLinkTracking(html, rewrite);
    expect(out).toContain(
      `href="https://track.test/api/tracking/click/tok?u=${encodeURIComponent("https://example.com/page")}"`,
    );
    expect(out).toContain(">Visit</a>");
  });

  it("linkifies bare URLs in text without touching tags", () => {
    const html = `<div>See https://example.com/x for more</div><img src="https://cdn.example/logo.png">`;
    const out = applyLinkTracking(html, rewrite);
    // bare URL became an anchor
    expect(out).toContain(
      `<a href="https://track.test/api/tracking/click/tok?u=${encodeURIComponent("https://example.com/x")}"`,
    );
    // the img src is a tag and must NOT be linkified
    expect(out).toContain(`<img src="https://cdn.example/logo.png">`);
    expect(out).not.toContain(
      `<a href="https://track.test/api/tracking/click/tok?u=${encodeURIComponent("https://cdn.example/logo.png")}"`,
    );
  });

  it("leaves mailto, tel, anchors and relative links alone", () => {
    const html = `<a href="mailto:a@b.com">mail</a><a href="tel:+1">call</a><a href="#x">jump</a><a href="/rel">rel</a>`;
    const out = applyLinkTracking(html, rewrite);
    expect(out).toContain('href="mailto:a@b.com"');
    expect(out).toContain('href="tel:+1"');
    expect(out).toContain('href="#x"');
    expect(out).toContain('href="/rel"');
    expect(out).not.toContain("track.test");
  });

  it("is idempotent — already-tracked links are not re-wrapped", () => {
    const html = `<div>https://example.com/x</div>`;
    const once = applyLinkTracking(html, rewrite);
    const twice = applyLinkTracking(once, rewrite);
    expect(twice).toBe(once);
  });

  it("trims trailing sentence punctuation from a bare URL", () => {
    const out = applyLinkTracking(`<div>Go to https://example.com/x.</div>`, rewrite);
    expect(out).toContain(encodeURIComponent("https://example.com/x"));
    expect(out).not.toContain(encodeURIComponent("https://example.com/x."));
    expect(out).toContain("</a>.</div>");
  });
});

describe("message building with link tracking", () => {
  const base = {
    fromName: "Leo",
    fromEmail: "leo@example.com",
    to: "lead@example.com",
    subject: "Hello",
    body: "Read more at https://example.com/article today",
    unsubscribeUrl: `https://app.test/unsubscribe?t=1`,
    signatureHtml: `<a href="https://example.com/sig">Signature</a>`,
  };

  it("adds NO tracking when no rewriter is attached (byte-identical behaviour)", () => {
    const html = buildMessageHtml(base);
    expect(html).not.toContain("/api/tracking/click/");
    expect(html).toContain("https://example.com/article");
  });

  it("rewrites links only when a rewriter is supplied", () => {
    const html = buildMessageHtml({
      ...base,
      linkRewriter: (u) => `https://track.test/c?u=${encodeURIComponent(u)}`,
    });
    expect(html).toContain("track.test");
    expect(html).toContain(encodeURIComponent("https://example.com/sig"));
  });

  it("never rewrites the plain-text part", () => {
    const text = buildMessageText({
      ...base,
      linkRewriter: (u) => `https://track.test/c?u=${encodeURIComponent(u)}`,
    });
    expect(text).toContain("https://example.com/article");
    expect(text).not.toContain("track.test");
  });
});

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

describe("recordClick ingestion", () => {
  it("records an attributed click and returns the heuristic kind", async () => {
    const res = await clicks.recordClick(trackingId, "https://example.com/a", {
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/605 Safari/605",
      ip: "203.0.113.7",
    });
    expect(res.recorded).toBe(true);
    const rows = await prisma.emailClickEvent.findMany({ where: { campaignId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].recipientId).toBe(recipientId);
    expect(rows[0].destination).toBe("https://example.com/a");
    expect(rows[0].provider).toBe("smtp");
    expect(rows[0].userId).toBe(userId);
  });

  it("collapses a same-requester repeat inside the window", async () => {
    const first = await clicks.recordClick(trackingId, "https://example.com/a", { ip: "198.51.100.9" });
    const second = await clicks.recordClick(trackingId, "https://example.com/a", { ip: "198.51.100.9" });
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(await prisma.emailClickEvent.count({ where: { campaignId } })).toBe(1);
  });

  it("records the same link again from a different requester (genuine re-click)", async () => {
    await clicks.recordClick(trackingId, "https://example.com/a", { ip: "198.51.100.9" });
    await clicks.recordClick(trackingId, "https://example.com/a", { ip: "198.51.100.10" });
    expect(await prisma.emailClickEvent.count({ where: { campaignId } })).toBe(2);
  });

  it("records nothing when the campaign has not opted in", async () => {
    await prisma.campaign.update({ where: { id: campaignId }, data: { linkTrackingEnabled: false } });
    const res = await clicks.recordClick(trackingId, "https://example.com/a", { ip: "1.1.1.1" });
    expect(res.recorded).toBe(false);
    expect(await prisma.emailClickEvent.count({ where: { campaignId } })).toBe(0);
  });

  it("records nothing for an unknown token or an unsafe destination", async () => {
    const unknown = await clicks.recordClick("nope", "https://example.com/a", { ip: "1.1.1.1" });
    const unsafe = await clicks.recordClick(trackingId, "javascript:alert(1)", { ip: "1.1.1.1" });
    expect(unknown.recorded).toBe(false);
    expect(unsafe.recorded).toBe(false);
    expect(await prisma.emailClickEvent.count({ where: { campaignId } })).toBe(0);
  });

  it("never throws for a deleted recipient", async () => {
    await prisma.campaignRecipient.deleteMany({ where: { campaignId } });
    await expect(
      clicks.recordClick(trackingId, "https://example.com/a", { ip: "1.1.1.1" }),
    ).resolves.toEqual({ recorded: false, kind: "unknown" });
  });
});
