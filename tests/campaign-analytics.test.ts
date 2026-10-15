/**
 * Campaign analytics aggregation — the numbers behind Overview/Opens/Replies/
 * Bounces/Mailbox performance.
 *
 * Proves the honesty rules at the data layer: unique vs total opens, human vs
 * automated split, campaign-scoped matched replies vs the inbox-wide unmatched
 * review bucket, evidence-only bounces, per-mailbox attribution, and ownership
 * (another user's campaign is not readable).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import { createUser, createSmtpAccount, createCampaign, createRecipients } from "./helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let stats: typeof import("@/lib/analytics/campaign-stats");

let userId: string;
let otherUserId: string;
let campaignId: string;
let m1: string;
let m2: string;
let r1: string;
let r2: string;

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  stats = await import("@/lib/analytics/campaign-stats");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  await prisma.emailOpenEvent.deleteMany({});
  await prisma.emailReplyEvent.deleteMany({});
  await prisma.bounceEvent.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.smtpAccount.deleteMany({});
  await prisma.user.deleteMany({});

  userId = (await createUser(prisma, `owner-${Date.now()}@test.example`)).id;
  otherUserId = (await createUser(prisma, `other-${Date.now()}@test.example`)).id;
  m1 = (await createSmtpAccount(prisma, userId, { email: "m1@test.example", imapHost: null })).id;
  m2 = (await createSmtpAccount(prisma, userId, { email: "m2@test.example", imapHost: null })).id;
  const campaign = await createCampaign(prisma, userId, { status: "active", smtpAccountId: m1 });
  campaignId = campaign.id;

  const rows = await createRecipients(prisma, campaignId, [
    { email: "r1@test.example", status: "sent", smtpAccountId: m1 },
    { email: "r2@test.example", status: "sent", smtpAccountId: m1 },
    { email: "r3@test.example", status: "failed", smtpAccountId: m2, lastError: "auth failed" },
    { email: "r4@test.example", status: "pending", smtpAccountId: m2 },
  ]);
  r1 = rows[0].id;
  r2 = rows[1].id;

  // opens: r1 human x2, r2 automated x1
  await prisma.emailOpenEvent.createMany({
    data: [
      { userId, campaignId, recipientId: r1, provider: "smtp", mailboxId: m1, kind: "human" },
      { userId, campaignId, recipientId: r1, provider: "smtp", mailboxId: m1, kind: "human" },
      { userId, campaignId, recipientId: r2, provider: "smtp", mailboxId: m1, kind: "automated" },
    ],
  });
  // replies: one matched for the campaign, two unmatched (user-wide review bucket)
  await prisma.emailReplyEvent.createMany({
    data: [
      { userId, campaignId, recipientId: r1, provider: "smtp", providerAccountId: m1, externalId: "x1", sender: "r1@test.example", receivedAt: new Date(), matched: true },
      { userId, campaignId: null, recipientId: null, provider: "smtp", providerAccountId: m1, externalId: "x2", sender: "stranger@x.test", receivedAt: new Date(), matched: false, unmatchedReason: "no_reference" },
      { userId, campaignId: null, recipientId: null, provider: "smtp", providerAccountId: m1, externalId: "x3", sender: "another@x.test", receivedAt: new Date(), matched: false, unmatchedReason: "token_not_found" },
    ],
  });
  // bounces: r1 hard + soft, r2 other
  await prisma.bounceEvent.createMany({
    data: [
      { userId, campaignId, recipientId: r1, provider: "smtp", mailboxId: m1, kind: "hard", code: "550", source: "smtp_rejected", dedupeKey: "smtp:1" },
      { userId, campaignId, recipientId: r1, provider: "smtp", mailboxId: m1, kind: "soft", code: "450", source: "smtp_rejected", dedupeKey: "smtp:2" },
      { userId, campaignId, recipientId: r2, provider: "smtp", mailboxId: m2, kind: "other", code: null, source: "smtp_rejected", dedupeKey: "smtp:1" },
    ],
  });
});

describe("getCampaignAnalytics", () => {
  it("reports recipient status counts", async () => {
    const a = await stats.getCampaignAnalytics(campaignId, userId);
    expect(a.recipientTotal).toBe(4);
    expect(a.sent).toBe(2);
    expect(a.failed).toBe(1);
    expect(a.remaining).toBe(1);
  });

  it("splits unique vs total opens and human vs automated", async () => {
    const a = await stats.getCampaignAnalytics(campaignId, userId);
    expect(a.openEvents).toBe(3);
    expect(a.uniqueOpeners).toBe(2);
    expect(a.humanOpens).toBe(2);
    expect(a.automatedOpens).toBe(1);
    expect(a.automatedOpeners).toBe(1);
  });

  it("counts matched replies per campaign and unmatched replies user-wide", async () => {
    const a = await stats.getCampaignAnalytics(campaignId, userId);
    expect(a.matchedReplies).toBe(1);
    expect(a.unmatchedReplies).toBe(2);
  });

  it("reports evidence-backed bounces by kind", async () => {
    const a = await stats.getCampaignAnalytics(campaignId, userId);
    expect(a.hardBounces).toBe(1);
    expect(a.softBounces).toBe(1);
    expect(a.otherBounces).toBe(1);
    expect(a.bouncedRecipients).toBe(2);
  });

  it("refuses to read another user's campaign", async () => {
    await expect(stats.getCampaignAnalytics(campaignId, otherUserId)).rejects.toThrow("not_found");
  });
});

describe("getCampaignMailboxPerformance", () => {
  it("attributes recipients, opens, bounces and replies per mailbox", async () => {
    const rows = await stats.getCampaignMailboxPerformance(campaignId, userId);
    const byId = new Map(rows.map((r) => [r.mailboxId, r]));

    const first = byId.get(m1)!;
    expect(first.recipients).toBe(2);
    expect(first.sent).toBe(2);
    expect(first.failed).toBe(0);
    expect(first.uniqueOpens).toBe(2);
    expect(first.bounces).toBe(2);
    expect(first.matchedReplies).toBe(1);

    const second = byId.get(m2)!;
    expect(second.recipients).toBe(2);
    expect(second.failed).toBe(1);
    expect(second.bounces).toBe(1);
  });

  it("refuses another user's campaign", async () => {
    await expect(stats.getCampaignMailboxPerformance(campaignId, otherUserId)).rejects.toThrow("not_found");
  });
});

describe("time-range filtering", () => {
  it("applies `since` to opens, replies and bounces but not the recipient snapshot", async () => {
    const old = new Date(Date.now() - 100 * 86_400_000);
    await prisma.emailOpenEvent.create({
      data: { userId, campaignId, recipientId: r1, provider: "smtp", mailboxId: m1, kind: "human", createdAt: old },
    });
    await prisma.emailReplyEvent.create({
      data: {
        userId, campaignId, recipientId: r1, provider: "smtp", providerAccountId: m1,
        externalId: "old-reply", sender: "r1@test.example", receivedAt: old, matched: true, createdAt: old,
      },
    });
    await prisma.bounceEvent.create({
      data: {
        userId, campaignId, recipientId: r2, provider: "smtp", mailboxId: m1,
        kind: "hard", code: "550", source: "smtp_rejected", dedupeKey: "smtp:old", at: old,
      },
    });

    const all = await stats.getCampaignAnalytics(campaignId, userId);
    expect(all.openEvents).toBe(4);
    expect(all.matchedReplies).toBe(2);
    expect(all.hardBounces).toBe(2);

    const recent = await stats.getCampaignAnalytics(campaignId, userId, {
      since: new Date(Date.now() - 30 * 86_400_000),
    });
    expect(recent.openEvents).toBe(3);
    expect(recent.matchedReplies).toBe(1);
    expect(recent.hardBounces).toBe(1);
    // Recipient snapshot is lifetime, regardless of the window.
    expect(recent.recipientTotal).toBe(4);
  });

  it("applies `since` to mailbox-performance engagement but not the snapshot", async () => {
    const old = new Date(Date.now() - 100 * 86_400_000);
    await prisma.emailOpenEvent.create({
      data: { userId, campaignId, recipientId: r2, provider: "smtp", mailboxId: m2, kind: "human", createdAt: old },
    });

    const all = await stats.getCampaignMailboxPerformance(campaignId, userId);
    expect(new Map(all.map((r) => [r.mailboxId, r])).get(m2)!.uniqueOpens).toBe(1);

    const recent = await stats.getCampaignMailboxPerformance(campaignId, userId, {
      since: new Date(Date.now() - 30 * 86_400_000),
    });
    const m2Row = new Map(recent.map((r) => [r.mailboxId, r])).get(m2)!;
    expect(m2Row.uniqueOpens).toBe(0);
    expect(m2Row.recipients).toBe(2); // snapshot unchanged
  });
});
