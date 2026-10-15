/**
 * Inbound reply classification — automatic replies and bounces are excluded
 * from genuine reply counts, but only by their automation headers; a normal
 * reply (even one that happens to carry a token) is still a reply.
 *
 * Two layers are asserted:
 *  - `classifyInbound` / `referencesWarmupMessage` are pure and exhaustive;
 *  - `ingestInboundMessage` (the real decision point shared by Gmail + IMAP)
 *    never persists an auto-reply, a DSN, or a warm-up reference as a reply,
 *    while a genuine token-bearing reply IS recorded and attributed.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let replies: typeof import("@/lib/analytics/replies");
let worker: typeof import("@/lib/analytics/reply-worker");

let userId: string;
let campaignId: string;
let recipientId: string;
let mailboxId: string;
const TOKEN = "atokenabcdefghijklmnopqrstu";

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  replies = await import("@/lib/analytics/replies");
  worker = await import("@/lib/analytics/reply-worker");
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

  userId = (await prisma.user.create({ data: { email: `rc-${Date.now()}@test.example`, name: "RC", passwordHash: "x" } })).id;
  campaignId = (await prisma.campaign.create({ data: { userId, name: "C", trackingEnabled: true } })).id;
  recipientId = (
    await prisma.campaignRecipient.create({
      data: { campaignId, recipient: "lead@test.example", status: "sent", trackingId: TOKEN, sentAt: new Date() },
    })
  ).id;
  mailboxId = "00000000-0000-0000-0000-0000000000ee";
});

describe("classifyInbound", () => {
  it("treats a normal token-bearing reply as a reply", () => {
    expect(
      replies.classifyInbound({ sender: "lead@test.example", inReplyTo: `<leo-${TOKEN}@mbox.example>`, subject: "Re: hello" }),
    ).toBe("reply");
  });

  it("classifies RFC 3834 Auto-Submitted and X-Autoreply as auto_reply", () => {
    expect(replies.classifyInbound({ autoSubmitted: "auto-replied" })).toBe("auto_reply");
    expect(replies.classifyInbound({ autoSubmitted: "auto-generated" })).toBe("auto_reply");
    expect(replies.classifyInbound({ xAutoreply: "yes" })).toBe("auto_reply");
  });

  it("classifies out-of-office subjects and Precedence markers as auto_reply", () => {
    expect(replies.classifyInbound({ subject: "Automatic reply: out of office" })).toBe("auto_reply");
    expect(replies.classifyInbound({ subject: "Re: Out of Office" })).toBe("auto_reply");
    expect(replies.classifyInbound({ subject: "OOO until Monday" })).toBe("auto_reply");
    expect(replies.classifyInbound({ precedence: "bulk" })).toBe("auto_reply");
    expect(replies.classifyInbound({ precedence: "junk" })).toBe("auto_reply");
  });

  it("does NOT treat 'Auto-Submitted: no' as an auto reply", () => {
    expect(replies.classifyInbound({ autoSubmitted: "no", subject: "Re: hello" })).toBe("reply");
  });

  it("classifies delivery-status reports and null senders as bounce", () => {
    expect(
      replies.classifyInbound({ contentType: "multipart/report; report-type=delivery-status; boundary=x" }),
    ).toBe("bounce");
    expect(replies.classifyInbound({ returnPath: "<>" })).toBe("bounce");
    expect(replies.classifyInbound({ sender: "MAILER-DAEMON@mail.example" })).toBe("bounce");
    expect(replies.classifyInbound({ subject: "Undeliverable: your message" })).toBe("bounce");
    expect(replies.classifyInbound({ subject: "Delivery Status Notification (Failure)" })).toBe("bounce");
  });

  it("prefers bounce over auto_reply when both signals are present", () => {
    expect(replies.classifyInbound({ autoSubmitted: "auto-replied", returnPath: "<>", subject: "Undeliverable" })).toBe(
      "bounce",
    );
  });

  it("does not misfire on ordinary subjects", () => {
    expect(replies.classifyInbound({ subject: "Re: question about pricing" })).toBe("reply");
    expect(replies.classifyInbound({ subject: "Following up" })).toBe("reply");
  });
});

describe("referencesWarmupMessage", () => {
  it("detects a warm-up Message-ID and ignores campaign tokens", () => {
    expect(replies.referencesWarmupMessage("<warmup-abc123@example.com>")).toBe(true);
    expect(replies.referencesWarmupMessage("<other@x> <warmup-cuid99@example.com>")).toBe(true);
    expect(replies.referencesWarmupMessage(`<leo-${TOKEN}@mbox.example>`)).toBe(false);
    expect(replies.referencesWarmupMessage(null)).toBe(false);
  });
});

describe("ingestInboundMessage exclusions", () => {
  const base = { provider: "gmail" as const, providerAccountId: "acct-1", mailboxSelfEmail: "me@mbox.example" };

  it("records a genuine token-bearing reply", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "genuine-1",
      headers: { sender: "lead@test.example", inReplyTo: `<leo-${TOKEN}@mbox.example>`, subject: "Re: hi" },
    });
    expect(res).toBe("recorded");
    const row = await prisma.emailReplyEvent.findFirstOrThrow({ where: { externalId: "genuine-1" } });
    expect(row.matched).toBe(true);
    expect(row.recipientId).toBe(recipientId);
  });

  it("never records an out-of-office auto-reply, even with our token", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "ooo-1",
      headers: {
        sender: "lead@test.example",
        inReplyTo: `<leo-${TOKEN}@mbox.example>`,
        subject: "Automatic reply: out of office",
        autoSubmitted: "auto-replied",
      },
    });
    expect(res).toBe("skipped");
    expect(await prisma.emailReplyEvent.count({ where: { externalId: "ooo-1" } })).toBe(0);
  });

  it("never records a bounce/DSN even with our token", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "dsn-1",
      headers: {
        sender: "MAILER-DAEMON@mail.example",
        inReplyTo: `<leo-${TOKEN}@mbox.example>`,
        contentType: "multipart/report; report-type=delivery-status",
        subject: "Undeliverable: hi",
      },
    });
    expect(res).toBe("skipped");
    expect(await prisma.emailReplyEvent.count({ where: { externalId: "dsn-1" } })).toBe(0);
  });

  it("never files a warm-up reply for review", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "warm-1",
      headers: { sender: "pool@test.example", inReplyTo: "<warmup-job123@mbox.example>", subject: "Re: Mailbox health check" },
    });
    expect(res).toBe("skipped");
    expect(await prisma.emailReplyEvent.count({ where: { externalId: "warm-1" } })).toBe(0);
  });

  it("skips mail from the mailbox to itself", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "self-1",
      headers: { sender: "me@mbox.example", inReplyTo: `<leo-${TOKEN}@mbox.example>` },
    });
    expect(res).toBe("skipped");
    expect(await prisma.emailReplyEvent.count()).toBe(0);
  });

  it("keeps an unrelated message out of the review bucket too", async () => {
    const res = await worker.ingestInboundMessage({
      ...base,
      userId,
      externalId: "other-1",
      headers: { sender: "news@example.com", subject: "Your weekly digest" },
    });
    expect(res).toBe("skipped");
    expect(await prisma.emailReplyEvent.count()).toBe(0);
  });
});
