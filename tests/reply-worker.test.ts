/**
 * Reply-sync worker — resilience and retention.
 *
 * The claims under test:
 *  - an expired OAuth token, a missing read scope, or an IMAP auth failure is
 *    checkpointed per-mailbox and NEVER crashes the pass;
 *  - a mailbox with no IMAP config is "unavailable", not an error;
 *  - ingestion is idempotent (the unique constraint, exercised via a second
 *    pass that must not double-count);
 *  - bounded retention purges only expired event rows.
 *
 * Providers are mocked (no network); the database and the worker's own control
 * flow are real.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";

const authClient = vi.hoisted(() => vi.fn(async (): Promise<never> => {
  throw new Error("invalid_grant: Token has been expired or revoked");
}));

vi.mock("@/lib/google", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/google")>();
  return { ...actual, getAuthorizedOAuthClient: authClient };
});

vi.mock("imapflow", () => {
  class ImapFlow {
    async connect(): Promise<void> {
      throw new Error("AUTHENTICATIONFAILED: invalid credentials");
    }
    async mailboxOpen(): Promise<{ exists: number }> {
      return { exists: 0 };
    }
    async search(): Promise<number[]> {
      return [];
    }
    async logout(): Promise<void> {
      return;
    }
  }
  return { ImapFlow };
});

import { encrypt } from "@/lib/encryption";
import { createUser, createSmtpAccount } from "./helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let worker: typeof import("@/lib/analytics/reply-worker");

async function createGoogleAccount(userId: string, opts: { email: string; readScope: boolean; refresh: boolean }) {
  return prisma.googleAccount.create({
    data: {
      userId,
      googleEmail: opts.email,
      accessTokenEncrypted: encrypt("access-token"),
      refreshTokenEncrypted: opts.refresh ? encrypt("refresh-token") : null,
      scopes: opts.readScope ? ["https://www.googleapis.com/auth/gmail.readonly"] : ["https://www.googleapis.com/auth/gmail.send"],
    },
  });
}

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  worker = await import("@/lib/analytics/reply-worker");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  authClient.mockClear();
  await prisma.mailboxSyncCheckpoint.deleteMany({});
  await prisma.emailOpenEvent.deleteMany({});
  await prisma.emailReplyEvent.deleteMany({});
  await prisma.bounceEvent.deleteMany({});
  await prisma.smtpAccount.deleteMany({});
  await prisma.googleAccount.deleteMany({});
  await prisma.user.deleteMany({});
});

describe("syncRepliesOnce", () => {
  it("checkpoints a Gmail account without the read scope as unavailable (no crash)", async () => {
    const user = await createUser(prisma, `g1-${Date.now()}@test.example`);
    const acc = await createGoogleAccount(user.id, { email: "g1@test.example", readScope: false, refresh: true });

    const summary = await worker.syncRepliesOnce();
    expect(summary.gmail.unavailable).toBe(1);
    expect(summary.gmail.failed).toBe(0);

    const cp = await prisma.mailboxSyncCheckpoint.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: "gmail", providerAccountId: acc.id } },
    });
    expect(cp.syncState).toBe("unavailable");
    expect(authClient).not.toHaveBeenCalled();
  });

  it("records an expired OAuth grant as an error but keeps the pass alive", async () => {
    const user = await createUser(prisma, `g2-${Date.now()}@test.example`);
    const acc = await createGoogleAccount(user.id, { email: "g2@test.example", readScope: true, refresh: true });

    const summary = await worker.syncRepliesOnce();
    expect(summary.gmail.failed).toBe(1);

    const cp = await prisma.mailboxSyncCheckpoint.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: "gmail", providerAccountId: acc.id } },
    });
    expect(cp.syncState).toBe("error");
    // The stored error is a stable kind, never the provider's raw text.
    expect(cp.lastError).toBe("authentication error");
  });

  it("records an IMAP auth failure as an error without throwing", async () => {
    const user = await createUser(prisma, `i1-${Date.now()}@test.example`);
    const acc = await createSmtpAccount(prisma, user.id, { email: "i1@test.example" });

    const summary = await worker.syncRepliesOnce();
    expect(summary.imap.failed).toBe(1);

    const cp = await prisma.mailboxSyncCheckpoint.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: "imap", providerAccountId: acc.id } },
    });
    expect(cp.syncState).toBe("error");
    expect(cp.lastError).toBe("authentication error");
  });

  it("survives repeated passes after failures (worker does not wedge)", async () => {
    const user = await createUser(prisma, `r-${Date.now()}@test.example`);
    await createGoogleAccount(user.id, { email: "r@test.example", readScope: true, refresh: true });
    await createSmtpAccount(prisma, user.id, { email: "r-smtp@test.example" });

    await expect(worker.syncRepliesOnce()).resolves.toBeDefined();
    await expect(worker.syncRepliesOnce()).resolves.toBeDefined();
  });

  it("does not scan SMTP mailboxes that have no IMAP configured", async () => {
    const user = await createUser(prisma, `n-${Date.now()}@test.example`);
    await createSmtpAccount(prisma, user.id, { email: "noimap@test.example", imapHost: null });

    const summary = await worker.syncRepliesOnce();
    // Reported as unavailable, but never connected to and never checkpointed.
    expect(summary.imap.processed + summary.imap.failed).toBe(0);
    expect(summary.imap.unavailable).toBe(1);
    expect(await prisma.mailboxSyncCheckpoint.count()).toBe(0);
  });

  it("reads a Gmail SMTP mailbox with no IMAP saved through imap.gmail.com", async () => {
    const user = await createUser(prisma, `g-${Date.now()}@test.example`);
    const acct = await createSmtpAccount(prisma, user.id, { email: "gm@test.example", imapHost: null });
    await prisma.smtpAccount.update({ where: { id: acct.id }, data: { host: "smtp.gmail.com" } });
    const cfg = worker.inboxImapConfig({ ...(await prisma.smtpAccount.findUniqueOrThrow({ where: { id: acct.id } })) });
    expect(cfg?.host).toBe("imap.gmail.com");
    expect(cfg?.port).toBe(993);

    const summary = await worker.syncRepliesOnce();
    // The mocked server refuses the login: it was attempted, and checkpointed.
    expect(summary.imap.failed).toBe(1);
    const cp = await prisma.mailboxSyncCheckpoint.findFirst({ where: { providerAccountId: acct.id } });
    expect(cp?.syncState).toBe("error");
  });
});

describe("unified inbox ingestion", () => {
  async function sentRecipient(email: string) {
    const user = await createUser(prisma, `u-${Date.now()}-${Math.random()}@test.example`);
    const campaign = await prisma.campaign.create({ data: { userId: user.id, name: "Owners" } });
    const recipient = await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, recipient: email, status: "sent", sentAt: new Date(), googleMessageId: "<abc123@smtp.example>" },
    });
    return { user, campaign, recipient };
  }

  it("links a reply without a tracking token to the lead by sender and stores its body", async () => {
    const { user, campaign, recipient } = await sentRecipient("Lead@Clinic.example");
    const res = await worker.ingestInboundMessage({
      userId: user.id,
      provider: "imap",
      providerAccountId: "acct-1",
      externalId: "<r1@clinic.example>",
      mailboxSelfEmail: "mark@ours.example",
      headers: { sender: "lead@clinic.example", subject: "Interested", receivedAt: new Date() },
      ownMailboxes: new Set(["mark@ours.example"]),
      loadBody: async () => ({ fromName: "Dr Lead", text: "Yes, call me Tuesday.\n\nOn Mon, Mark wrote:\n> Hi" }),
    });
    expect(res).toBe("recorded");
    const row = await prisma.emailReplyEvent.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.matched).toBe(true);
    expect(row.campaignId).toBe(campaign.id);
    expect(row.recipientId).toBe(recipient.id);
    expect(row.fromName).toBe("Dr Lead");
    expect(row.snippet).toBe("Yes, call me Tuesday.");
    expect(row.toEmail).toBe("mark@ours.example");
    expect(row.isRead).toBe(false);
  });

  it("links by In-Reply-To matching the stored Message-ID", async () => {
    const { user, recipient } = await sentRecipient("x@clinic.example");
    await worker.ingestInboundMessage({
      userId: user.id,
      provider: "imap",
      providerAccountId: "acct-1",
      externalId: "<r2@other.example>",
      mailboxSelfEmail: "mark@ours.example",
      headers: { sender: "assistant@other.example", subject: "Re: hello", inReplyTo: "<abc123@smtp.example>", receivedAt: new Date() },
      loadBody: async () => ({ fromName: null, text: "Forwarded to the doctor." }),
    });
    const row = await prisma.emailReplyEvent.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.recipientId).toBe(recipient.id);
  });

  it("skips warm-up mail between our own mailboxes but keeps all other mail with a kind", async () => {
    const { user } = await sentRecipient("y@clinic.example");
    const base = {
      userId: user.id,
      provider: "imap" as const,
      providerAccountId: "acct-1",
      mailboxSelfEmail: "mark@ours.example",
      ownMailboxes: new Set(["mark@ours.example", "lucas@ours.example"]),
      loadBody: async () => ({ fromName: null, text: "x" }),
    };
    expect(
      await worker.ingestInboundMessage({ ...base, externalId: "<w1@x>", headers: { sender: "lucas@ours.example", subject: "Re: catch up" } }),
    ).toBe("skipped");
    expect(
      await worker.ingestInboundMessage({ ...base, externalId: "<n1@x>", headers: { sender: "news@shop.example", subject: "Sale" } }),
    ).toBe("recorded");
    expect(
      await worker.ingestInboundMessage({
        ...base,
        externalId: "<a1@x>",
        folder: "spam",
        headers: { sender: "y@clinic.example", subject: "Out of office", autoSubmitted: "auto-replied" },
      }),
    ).toBe("recorded");
    const rows = await prisma.emailReplyEvent.findMany({ where: { userId: user.id }, orderBy: { externalId: "asc" } });
    expect(rows.map((r) => [r.externalId, r.kind, r.folder, r.matched])).toEqual([
      ["<a1@x>", "auto_reply", "spam", false],
      ["<n1@x>", "other", "inbox", false],
    ]);
    // The auto-reply is linked to the lead for display, but never counts as a reply.
    expect(rows[0].recipientId).not.toBeNull();
    expect(await prisma.emailReplyEvent.count({ where: { userId: user.id, matched: true } })).toBe(0);
  });

  it("fills the body of a reply recorded before the inbox existed", async () => {
    const { user, recipient } = await sentRecipient("z@clinic.example");
    await prisma.emailReplyEvent.create({
      data: {
        userId: user.id, provider: "imap", providerAccountId: "acct-1", externalId: "<old@clinic.example>",
        sender: "z@clinic.example", subject: "Re: hi", receivedAt: new Date(), matched: false, unmatchedReason: "no_reference",
      },
    });
    await worker.ingestInboundMessage({
      userId: user.id, provider: "imap", providerAccountId: "acct-1", externalId: "<old@clinic.example>",
      mailboxSelfEmail: "mark@ours.example", headers: { sender: "z@clinic.example", subject: "Re: hi", receivedAt: new Date() },
      loadBody: async () => ({ fromName: "Zed", text: "Not interested." }),
    });
    const rows = await prisma.emailReplyEvent.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].bodyText).toBe("Not interested.");
    expect(rows[0].matched).toBe(true);
    expect(rows[0].recipientId).toBe(recipient.id);
  });
});

describe("inbox noise filter", () => {
  it("skips bounce notices and DMARC reports", async () => {
    const user = await createUser(prisma, `d-${Date.now()}@test.example`);
    const base = {
      userId: user.id,
      provider: "imap" as const,
      providerAccountId: "acct-d",
      mailboxSelfEmail: "mark@ours.example",
      loadBody: async () => ({ fromName: null, text: "x" }),
    };
    for (const [id, headers] of [
      ["<b1@x>", { sender: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)" }],
      ["<d1@x>", { sender: "noreply-dmarc-support@google.com", subject: "Report domain: ours.example Submitter: google.com" }],
      ["<d2@x>", { sender: "reports@other.example", subject: "[Preview] Report Domain: ours.example" }],
    ] as const) {
      expect(await worker.ingestInboundMessage({ ...base, externalId: id, headers })).toBe("skipped");
    }
    expect(await prisma.emailReplyEvent.count({ where: { userId: user.id } })).toBe(0);
  });
});

describe("bounce notices", () => {
  it("suppress the failed address and stop its follow-ups; temporary failures are ignored", async () => {
    const user = await createUser(prisma, `b-${Date.now()}@test.example`);
    const campaign = await prisma.campaign.create({ data: { userId: user.id, name: "C" } });
    const rec = await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, recipient: "gone@clinic.example", status: "sent", sentAt: new Date() },
    });
    const text = [
      "Address not found",
      "",
      "Your message wasn't delivered to gone@clinic.example because the address couldn't be found.",
      "",
      "Final-Recipient: rfc822; gone@clinic.example",
      "Status: 5.1.1",
    ].join("\n");
    expect(await worker.handleBounceNotice(user.id, "mark@ours.example", text)).toBe(1);
    expect(await prisma.suppression.count({ where: { userId: user.id, email: "gone@clinic.example" } })).toBe(1);
    const after = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.followUpStoppedAt).not.toBeNull();

    const temp = "Delivery incomplete. The recipient's mailbox is full, we'll try again later. 4.2.2 full@clinic.example";
    expect(await worker.handleBounceNotice(user.id, "mark@ours.example", temp)).toBe(0);
  });
});

describe("stripQuotedReply", () => {
  it("cuts Gmail and Outlook quoted history", () => {
    expect(worker.stripQuotedReply("Sounds good\n\nOn Tue, Dec 1, 2026 at 9:00 AM Mark <m@x.com> wrote:\n> old")).toBe("Sounds good");
    expect(worker.stripQuotedReply("Sure\n\nFrom: Mark\nSent: Monday\nTo: me")).toBe("Sure");
    expect(worker.stripQuotedReply("Thanks\n-----Original Message-----\nold")).toBe("Thanks");
  });
});

describe("cleanupTrackingEvents", () => {
  it("purges only events older than the retention window", async () => {
    const user = await createUser(prisma, `c-${Date.now()}@test.example`);
    const campaign = await prisma.campaign.create({ data: { userId: user.id, name: "C" } });
    const recipient = await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, recipient: "c@test.example", status: "sent" },
    });

    const old = new Date(Date.now() - 400 * 86_400_000);
    const fresh = new Date();
    await prisma.emailOpenEvent.createMany({
      data: [
        { userId: user.id, campaignId: campaign.id, recipientId: recipient.id, provider: "smtp", kind: "human", createdAt: old },
        { userId: user.id, campaignId: campaign.id, recipientId: recipient.id, provider: "smtp", kind: "human", createdAt: fresh },
      ],
    });

    const purged = await worker.cleanupTrackingEvents();
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await prisma.emailOpenEvent.count()).toBe(1);
  });
});
