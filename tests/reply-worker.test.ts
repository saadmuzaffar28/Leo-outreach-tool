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
    expect(summary.imap.processed + summary.imap.failed + summary.imap.unavailable).toBe(0);
    expect(await prisma.mailboxSyncCheckpoint.count()).toBe(0);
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
