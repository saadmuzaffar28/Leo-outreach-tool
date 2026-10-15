/**
 * Bounce classification + evidence-backed recording.
 *
 * The distinguishing claim: a BounceEvent requires server evidence (an SMTP
 * envelope rejection), is classified from the reply code only, stores a short
 * code and NEVER the raw server reply (which can echo credentials), and is
 * idempotent per attempt.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let bounces: typeof import("@/lib/analytics/bounces");
let userId: string;
let campaignId: string;
let recipientId: string;

const classifySmtpBounce = (response: string | undefined) => bounces.classifySmtpBounce(response);

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  bounces = await import("@/lib/analytics/bounces");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  await prisma.bounceEvent.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.user.deleteMany({});
  userId = (await prisma.user.create({ data: { email: `b-${Date.now()}@test.example`, name: "B", passwordHash: "x" } })).id;
  campaignId = (await prisma.campaign.create({ data: { userId, name: "C" } })).id;
  recipientId = (
    await prisma.campaignRecipient.create({ data: { campaignId, recipient: "x@test.example", status: "failed" } })
  ).id;
});

describe("classifySmtpBounce", () => {
  it("classifies permanent 5.x as hard", () => {
    expect(classifySmtpBounce("550 5.1.1 The email account does not exist").kind).toBe("hard");
    expect(classifySmtpBounce("550 5.1.1 The email account does not exist").code).toBe("5.1.1");
    expect(classifySmtpBounce("554 message rejected").kind).toBe("hard");
    expect(classifySmtpBounce("521 spam blocked").kind).toBe("hard");
    expect(classifySmtpBounce("550 5.7.1 policy rejection").kind).toBe("hard");
  });

  it("classifies transient 4.x as soft", () => {
    expect(classifySmtpBounce("450 4.2.1 mailbox busy").kind).toBe("soft");
    expect(classifySmtpBounce("452 4.2.2 over quota").kind).toBe("soft");
  });

  it("classifies mailbox-full 5.2.x as soft", () => {
    expect(classifySmtpBounce("552 5.2.2 mailbox full").kind).toBe("soft");
    expect(classifySmtpBounce("552 5.2.3 message too large").kind).toBe("soft");
  });

  it("returns other when there is no parseable code", () => {
    expect(classifySmtpBounce("").kind).toBe("other");
    expect(classifySmtpBounce(undefined).kind).toBe("other");
    expect(classifySmtpBounce("connection refused").kind).toBe("other");
  });

  it("never returns anything but the short code", () => {
    const cls = classifySmtpBounce("550 5.1.1 user unknown; auth=secret-credential");
    expect(cls.code).toBe("5.1.1");
    expect(cls.code).not.toContain("secret-credential");
  });
});

describe("recordSmtpRejection", () => {
  it("records a classified bounce with only a short code", async () => {
    const kind = await bounces.recordSmtpRejection({
      userId,
      campaignId,
      recipientId,
      mailboxId: "mbox-1",
      attempts: 1,
      response: "550 5.1.1 user unknown; AUTH=leaked-secret",
    });
    expect(kind).toBe("hard");
    const row = await prisma.bounceEvent.findFirstOrThrow({ where: { recipientId } });
    expect(row.kind).toBe("hard");
    expect(row.code).toBe("5.1.1");
    expect(row.source).toBe("smtp_rejected");
    expect(row.dedupeKey).toBe("smtp:1");
    expect(JSON.stringify(row)).not.toContain("leaked-secret");
  });

  it("is idempotent per attempt (no double-count on retries)", async () => {
    const input = { userId, campaignId, recipientId, mailboxId: "mbox-1", attempts: 2, response: "450 4.2.1 busy" };
    await bounces.recordSmtpRejection(input);
    await bounces.recordSmtpRejection(input);
    expect(await prisma.bounceEvent.count({ where: { recipientId } })).toBe(1);

    await bounces.recordSmtpRejection({ ...input, attempts: 3 });
    expect(await prisma.bounceEvent.count({ where: { recipientId } })).toBe(2);
  });
});
