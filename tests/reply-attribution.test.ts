/**
 * Reply attribution + idempotent ingestion.
 *
 * The load-bearing claims:
 *  - a reply is attributed ONLY through our Message-ID token, and only to a
 *    recipient owned by the same user;
 *  - re-ingesting the same provider message can never double-count;
 *  - a reply-shaped message without a token is kept unmatched (never invented).
 *
 * Runs against the real throwaway Postgres — the dedupe guarantee is the
 * UNIQUE(provider, providerAccountId, externalId) constraint, not JS.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let replies: typeof import("@/lib/analytics/replies");

let userA: string;
let userB: string;
let campaignAId: string;
let recipientAId: string;
let tokenA: string;
let mailboxA: string;

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  replies = await import("@/lib/analytics/replies");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  await prisma.emailReplyEvent.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.smtpAccount.deleteMany({});
  await prisma.user.deleteMany({});

  userA = (await prisma.user.create({ data: { email: `a-${Date.now()}@test.example`, name: "A", passwordHash: "x" } })).id;
  userB = (await prisma.user.create({ data: { email: `b-${Date.now()}@test.example`, name: "B", passwordHash: "x" } })).id;

  const campaign = await prisma.campaign.create({ data: { userId: userA, name: "A campaign", trackingEnabled: true } });
  campaignAId = campaign.id;
  tokenA = "atokenabcdefghijklmnopqrstu";
  const recipient = await prisma.campaignRecipient.create({
    data: { campaignId: campaignAId, recipient: "lead@test.example", status: "sent", trackingId: tokenA, sentAt: new Date() },
  });
  recipientAId = recipient.id;
  mailboxA = "00000000-0000-0000-0000-0000000000aa";
});

describe("attributeReply", () => {
  it("matches a reply via our token in In-Reply-To", async () => {
    const found = await replies.attributeReply(userA, {
      inReplyTo: `<leo-${tokenA}@mailbox.example>`,
    });
    expect(found).toEqual({ campaignId: campaignAId, recipientId: recipientAId });
  });

  it("matches a reply via a token buried in References", async () => {
    const found = await replies.attributeReply(userA, {
      references: "<other@x.example> <leo-" + tokenA + "@mailbox.example>",
    });
    expect(found?.recipientId).toBe(recipientAId);
  });

  it("never attributes across users", async () => {
    const found = await replies.attributeReply(userB, { inReplyTo: `<leo-${tokenA}@mailbox.example>` });
    expect(found).toBeNull();
  });

  it("returns null when no token is present", async () => {
    expect(await replies.attributeReply(userA, { inReplyTo: "<plain@elsewhere.example>" })).toBeNull();
    expect(await replies.attributeReply(userA, { subject: "Re: hello" })).toBeNull();
  });
});

describe("recordReply", () => {
  it("is idempotent on (provider, account, externalId)", async () => {
    const input = {
      userId: userA,
      provider: "gmail" as const,
      providerAccountId: mailboxA,
      externalId: "gmail-msg-1",
      headers: { sender: "lead@test.example", inReplyTo: `<leo-${tokenA}@mailbox.example>`, subject: "Re: hi" },
      attribution: { campaignId: campaignAId, recipientId: recipientAId },
    };
    expect(await replies.recordReply(input)).toBe("created");
    expect(await replies.recordReply(input)).toBe("already-exists");

    const rows = await prisma.emailReplyEvent.findMany({ where: { userId: userA } });
    expect(rows).toHaveLength(1);
    expect(rows[0].matched).toBe(true);
    expect(rows[0].campaignId).toBe(campaignAId);
  });

  it("stores unmatched, reply-shaped messages for review (never invented)", async () => {
    await replies.recordReply({
      userId: userA,
      provider: "imap" as const,
      providerAccountId: mailboxA,
      externalId: "imap-uid-9",
      headers: { sender: "someone@elsewhere.example", subject: "Re: question", references: "<x@y.example>" },
      attribution: null,
      unmatchedReason: "token_not_found",
    });
    const row = await prisma.emailReplyEvent.findFirstOrThrow({ where: { userId: userA } });
    expect(row.matched).toBe(false);
    expect(row.campaignId).toBeNull();
    expect(row.recipientId).toBeNull();
    expect(row.unmatchedReason).toBe("token_not_found");
  });

  it("skips messages with no sender", async () => {
    const res = await replies.recordReply({
      userId: userA,
      provider: "gmail" as const,
      providerAccountId: mailboxA,
      externalId: "no-sender",
      headers: { sender: "  " },
    });
    expect(res).toBe("already-exists");
    expect(await prisma.emailReplyEvent.count()).toBe(0);
  });
});
