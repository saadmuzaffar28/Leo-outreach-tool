/**
 * Opener automation: engaged readers (N+ real opens, first open H+ hours ago,
 * no reply, not suppressed) are added to the automation campaign once.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import { createUser, createSmtpAccount, createTemplate, createCampaign } from "./helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let automation: typeof import("@/lib/opener-automation");

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  automation = await import("@/lib/opener-automation");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

const HOUR = 3_600_000;

async function opens(userId: string, campaignId: string, recipientId: string, n: number, firstAt: Date, kind = "human") {
  for (let i = 0; i < n; i++) {
    await prisma.emailOpenEvent.create({
      data: { userId, campaignId, recipientId, provider: "smtp", kind, createdAt: new Date(firstAt.getTime() + i * 60_000) },
    });
  }
}

describe("runOpenerAutomation", () => {
  it("adds only 3+ real openers whose first open is 24h+ old, with no reply, once", async () => {
    const user = await createUser(prisma, `oa-${Date.now()}@test.example`);
    const box = await createSmtpAccount(prisma, user.id, { email: `box-${Date.now()}@test.example` });
    const tpl = await createTemplate(prisma, user.id);
    const source = await createCampaign(prisma, user.id, { status: "active", templateId: tpl.id, smtpAccountId: box.id });
    const auto = await createCampaign(prisma, user.id, { status: "draft", templateId: tpl.id, smtpAccountId: box.id });
    await prisma.campaign.update({
      where: { id: auto.id },
      data: { autoAddOpenersAfterHours: 24, autoAddOpenersMinOpens: 3, isOpenerCampaign: true },
    });

    const now = new Date();
    const old = new Date(now.getTime() - 30 * HOUR);
    const fresh = new Date(now.getTime() - 2 * HOUR);
    const mk = (email: string) =>
      prisma.campaignRecipient.create({
        data: { campaignId: source.id, recipient: email, status: "sent", sentAt: old, smtpAccountId: box.id },
      });
    const hot = await mk("hot@clinic.example");
    const twoOpens = await mk("two@clinic.example");
    const tooSoon = await mk("soon@clinic.example");
    const replied = await mk("replied@clinic.example");
    const suppressed = await mk("supp@clinic.example");
    const bots = await mk("bots@clinic.example");

    await opens(user.id, source.id, hot.id, 4, old);
    await opens(user.id, source.id, twoOpens.id, 2, old);
    await opens(user.id, source.id, tooSoon.id, 5, fresh);
    await opens(user.id, source.id, replied.id, 3, old);
    await opens(user.id, source.id, suppressed.id, 3, old);
    await opens(user.id, source.id, bots.id, 6, old, "automated");
    await prisma.emailReplyEvent.create({
      data: {
        userId: user.id, provider: "imap", providerAccountId: box.id, externalId: "<r@x>", sender: "replied@clinic.example",
        receivedAt: now, matched: true, recipientId: replied.id, campaignId: source.id, kind: "reply",
      },
    });
    await prisma.suppression.create({ data: { userId: user.id, email: "supp@clinic.example" } });

    const added = await automation.runOpenerAutomation(now);
    expect(added).toBe(1);
    const rows = await prisma.campaignRecipient.findMany({ where: { campaignId: auto.id } });
    expect(rows.map((r) => r.recipient)).toEqual(["hot@clinic.example"]);
    expect(rows[0].smtpAccountId).toBe(box.id); // same mailbox as before
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: auto.id } })).status).toBe("active");

    // Running again never adds the same person twice.
    expect(await automation.runOpenerAutomation(now)).toBe(0);
  });
});
