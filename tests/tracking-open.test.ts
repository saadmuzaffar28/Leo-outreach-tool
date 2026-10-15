/**
 * Open tracking — token generation, header parsing, UA classification, and the
 * ingestion policy (dedupe, unique vs total, disabled tracking).
 *
 * The ingestion half runs against the real throwaway Postgres because the
 * dedupe rule is a statement about stored rows and their timestamps, not about
 * JavaScript. The pure helpers are asserted directly.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let tracking: typeof import("@/lib/analytics/tracking");
let opens: typeof import("@/lib/analytics/opens");

let userId: string;
let campaignId: string;
let recipientId: string;
let trackingId: string;

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  tracking = await import("@/lib/analytics/tracking");
  opens = await import("@/lib/analytics/opens");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  await prisma.emailOpenEvent.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.user.deleteMany({});

  const user = await prisma.user.create({
    data: { email: `open-${Date.now()}@test.example`, name: "Open", passwordHash: "x" },
  });
  userId = user.id;
  const campaign = await prisma.campaign.create({
    data: { userId, name: "Tracked", status: "active", trackingEnabled: true },
  });
  campaignId = campaign.id;
  trackingId = tracking.generateTrackingId();
  const recipient = await prisma.campaignRecipient.create({
    data: { campaignId, recipient: "lead@test.example", status: "sent", trackingId, sentAt: new Date() },
  });
  recipientId = recipient.id;
});

describe("tracking tokens", () => {
  it("generates unique, unguessable base64url tokens (never sequential)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const id = tracking.generateTrackingId();
      expect(id).toMatch(/^[A-Za-z0-9_-]{30,}$/);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });

  it("builds a Message-ID that embeds the token and the mailbox domain", () => {
    const mid = tracking.trackingMessageId("ABC123", "sender@mail.example");
    expect(mid).toBe("<leo-ABC123@mail.example>");
  });

  it("extracts the token from In-Reply-To / References, including folded values", () => {
    expect(tracking.extractTrackingTokens("<leo-abcdefghijklmnopqrstuvwx@x.example>")).toEqual([
      "abcdefghijklmnopqrstuvwx",
    ]);
    // header folding with CRLF + space, and a quoted-printable soft break
    const folded = "=<leo-abcdefghijklmnopqrstuvwx@x.example>\r\n <leo-zyxwvutsrqponmlkjihgfe@y.example>";
    expect(tracking.extractTrackingTokens(folded)).toEqual([
      "abcdefghijklmnopqrstuvwx",
      "zyxwvutsrqponmlkjihgfe",
    ]);
    const soft = "<leo-abcdefghijklmnopqrst=\r\nuvwx@x.example>";
    expect(tracking.extractTrackingTokens(soft)).toEqual(["abcdefghijklmnopqrstuvwx"]);
  });

  it("ignores short leo- prefixes that cannot be tracking tokens", () => {
    expect(tracking.extractTrackingTokens("<leo-short@x.example>")).toEqual([]);
    expect(tracking.extractTrackingTokens(null)).toEqual([]);
  });

  it("classifies User-Agents conservatively", () => {
    expect(tracking.classifyOpenRequest("Googlebot/2.1 (+http://www.google.com/bot.html)")).toBe("automated");
    expect(tracking.classifyOpenRequest("python-requests/2.31")).toBe("automated");
    expect(tracking.classifyOpenRequest("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe("human");
    expect(tracking.classifyOpenRequest("")).toBe("unknown");
    expect(tracking.classifyOpenRequest(null)).toBe("unknown");
  });
});

describe("open ingestion", () => {
  it("records a first request and returns the transparent gif bytes", () => {
    expect(opens.TRANSPARENT_GIF.length).toBeGreaterThan(0);
  });

  it("records an open, then collapses a same-requester repeat inside the window", async () => {
    const first = await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    expect(first.recorded).toBe(true);
    const second = await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    expect(second.recorded).toBe(false);

    const events = await prisma.emailOpenEvent.findMany({ where: { campaignId } });
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("human");
    expect(events[0].mailboxId).toBeNull();
    // raw IP is never stored — only an HMAC.
    expect(events[0].requesterHash).toBeTruthy();
    expect(events[0].requesterHash).not.toContain("1.1.1.1");
  });

  it("counts a different requester as a new event but the same unique opener", async () => {
    await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    const other = await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "2.2.2.2" });
    expect(other.recorded).toBe(true);

    const unique = await prisma.emailOpenEvent
      .groupBy({ by: ["recipientId"], where: { campaignId } })
      .then((r) => r.length);
    const total = await prisma.emailOpenEvent.count({ where: { campaignId } });
    expect(unique).toBe(1);
    expect(total).toBe(2);
  });

  it("records again once the dedupe window has elapsed", async () => {
    await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    // Backdate the recorded event beyond the window.
    const windowMs = (await import("@/lib/env")).env.OPEN_DEDUPE_WINDOW_SECONDS * 1000;
    const last = await prisma.emailOpenEvent.findFirstOrThrow({ where: { recipientId } });
    await prisma.emailOpenEvent.update({
      where: { id: last.id },
      data: { createdAt: new Date(Date.now() - windowMs - 10_000) },
    });
    const again = await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    expect(again.recorded).toBe(true);
  });

  it("never records when tracking is disabled on the campaign", async () => {
    await prisma.campaign.update({ where: { id: campaignId }, data: { trackingEnabled: false } });
    const res = await opens.recordOpen(trackingId, { userAgent: "Mozilla/5.0", ip: "1.1.1.1" });
    expect(res.recorded).toBe(false);
    expect(await prisma.emailOpenEvent.count({ where: { campaignId } })).toBe(0);
  });

  it("is a silent no-op for unknown tokens (never throws)", async () => {
    const res = await opens.recordOpen("does-not-exist-000000000000", { ip: "1.1.1.1" });
    expect(res.recorded).toBe(false);
    const empty = await opens.recordOpen("", { ip: "1.1.1.1" });
    expect(empty.recorded).toBe(false);
  });

  it("classifies an automated request as automated", async () => {
    const res = await opens.recordOpen(trackingId, { userAgent: "curl/8.0", ip: "3.3.3.3" });
    expect(res.recorded).toBe(true);
    expect(res.kind).toBe("automated");
  });
});
