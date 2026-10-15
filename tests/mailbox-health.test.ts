/**
 * Mailbox health — the transparent score, DNS diagnostics, and per-user
 * isolation of the mailbox list.
 *
 * The score's central honesty rule is asserted here: below the minimum number
 * of accepted sends a mailbox is "Not enough data" — never "healthy" merely
 * because nothing failed. DNS is mocked so the four lookups are deterministic;
 * the isolation half runs against the real database.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";

const dnsMock = vi.hoisted(() => ({ resolveTxt: vi.fn(), resolveMx: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: dnsMock }));

import { computeHealthScore, type MailboxHealthSignals } from "@/lib/analytics/health";
import { checkDomainDns, clearDnsCache } from "@/lib/analytics/dns";
import { createSmtpAccount } from "./helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

function signals(overrides: Partial<MailboxHealthSignals> = {}): MailboxHealthSignals {
  return {
    accepted: 100,
    attemptedBounces: 100,
    hardBounces: 0,
    softBounces: 0,
    otherBounces: 0,
    sendFailures: 0,
    recentErrors: 0,
    dnsChecks: [],
    ...overrides,
  };
}

describe("computeHealthScore", () => {
  it("is 'Not enough data' below the minimum accepted sends", () => {
    const s = computeHealthScore(signals({ accepted: 5, attemptedBounces: 5 }));
    expect(s.level).toBe("insufficient");
    expect(s.score).toBeNull();
    expect(s.reasons[0]).toMatch(/Not enough data/i);
  });

  it("never labels an unscored mailbox healthy just because nothing failed", () => {
    const s = computeHealthScore(signals({ accepted: 0, attemptedBounces: 0 }));
    expect(s.level).not.toBe("healthy");
    expect(s.score).toBeNull();
  });

  it("scores a clean mailbox 100 and still warns it is telemetry only", () => {
    const s = computeHealthScore(signals());
    expect(s.score).toBe(100);
    expect(s.level).toBe("healthy");
    expect(s.reasons[0]).toMatch(/telemetry only|provider reputation/i);
  });

  it("penalises a high hard-bounce rate", () => {
    const s = computeHealthScore(signals({ hardBounces: 20 }));
    expect(s.score).toBe(75);
    expect(s.level).toBe("warning");
    expect(s.reasons.join(" ")).toMatch(/Hard bounce/i);
  });

  it("penalises soft bounces and send failures", () => {
    const s = computeHealthScore(signals({ softBounces: 30, sendFailures: 20 }));
    expect(s.score).toBe(100 - 10 - 15);
  });

  it("penalises DNS record failures more than lookup errors", () => {
    const fail = computeHealthScore(
      signals({
        dnsChecks: [
          { record: "SPF", status: "fail", detail: "none", remediation: "add it" },
          { record: "DKIM", status: "fail", detail: "none", remediation: "add it" },
          { record: "DMARC", status: "fail", detail: "none", remediation: "add it" },
          { record: "MX", status: "fail", detail: "none", remediation: "add it" },
        ],
      }),
    );
    expect(fail.score).toBe(100 - 15 - 15 - 10 - 10);

    const err = computeHealthScore(
      signals({ dnsChecks: [{ record: "SPF", status: "error", detail: "timed out", remediation: "retry" }] }),
    );
    expect(err.score).toBe(95);
  });

  it("clamps at zero", () => {
    const s = computeHealthScore(
      signals({
        hardBounces: 100,
        softBounces: 100,
        sendFailures: 100,
        recentErrors: 1,
        dnsChecks: [
          { record: "SPF", status: "fail", detail: "", remediation: "" },
          { record: "DKIM", status: "fail", detail: "", remediation: "" },
          { record: "DMARC", status: "fail", detail: "", remediation: "" },
          { record: "MX", status: "fail", detail: "", remediation: "" },
        ],
      }),
    );
    expect(s.score).toBe(0);
    expect(s.level).toBe("poor");
  });
});

describe("checkDomainDns", () => {
  beforeEach(() => {
    clearDnsCache();
    dnsMock.resolveTxt.mockReset();
    dnsMock.resolveMx.mockReset();
  });

  it("reports all four records configured when present", async () => {
    dnsMock.resolveTxt.mockImplementation((name: string) => {
      if (name === "ok.example") return Promise.resolve([["v=spf1 -all"]]);
      if (name === "default._domainkey.ok.example") return Promise.resolve([["v=DKIM1; p=abc123"]]);
      if (name === "_dmarc.ok.example") return Promise.resolve([["v=DMARC1; p=reject"]]);
      return Promise.resolve([]);
    });
    dnsMock.resolveMx.mockResolvedValue([{ exchange: "mx.ok.example", priority: 10 }]);

    const res = await checkDomainDns("ok.example");
    expect(res.allOk).toBe(true);
    expect(res.errors).toBe(0);
    expect(res.checks.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("reports a missing record as 'fail' (not configured)", async () => {
    dnsMock.resolveTxt.mockResolvedValue([]);
    dnsMock.resolveMx.mockRejectedValue(new Error("queryMx ENODATA No MX"));
    const res = await checkDomainDns("none.example");
    expect(res.allOk).toBe(false);
    expect(res.checks.every((c) => c.status === "fail")).toBe(true);
    expect(res.checks.find((c) => c.record === "SPF")?.detail).toMatch(/No SPF/i);
  });

  it("distinguishes a lookup error from a missing MX record", async () => {
    dnsMock.resolveTxt.mockResolvedValue([]);
    dnsMock.resolveMx.mockRejectedValue(new Error("ESERVFAIL query failed"));
    const res = await checkDomainDns("err.example");
    const mx = res.checks.find((c) => c.record === "MX");
    expect(mx?.status).toBe("error");
    expect(res.errors).toBe(1);
  });

  it("caches results for the same domain", async () => {
    dnsMock.resolveTxt.mockResolvedValue([]);
    dnsMock.resolveMx.mockResolvedValue([]);
    await checkDomainDns("cache.example");
    const calls = dnsMock.resolveTxt.mock.calls.length;
    await checkDomainDns("cache.example");
    expect(dnsMock.resolveTxt.mock.calls.length).toBe(calls);
  });
});

// ---------------------------------------------------------------------------
// Isolation (real DB)
// ---------------------------------------------------------------------------

let prisma: PrismaClient;
let mailboxHealth: typeof import("@/lib/analytics/mailbox-health");

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  mailboxHealth = await import("@/lib/analytics/mailbox-health");
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

describe("listMailboxHealth isolation", () => {
  beforeEach(async () => {
    clearDnsCache();
    dnsMock.resolveTxt.mockResolvedValue([]);
    dnsMock.resolveMx.mockResolvedValue([]);
    await prisma.smtpAccount.deleteMany({});
    await prisma.user.deleteMany({});
  });

  it("only ever returns the calling user's mailboxes", async () => {
    const userA = (await prisma.user.create({ data: { email: "iso-a@test.example", name: "A", passwordHash: "x" } })).id;
    const userB = (await prisma.user.create({ data: { email: "iso-b@test.example", name: "B", passwordHash: "x" } })).id;
    await prisma.smtpAccount.create({
      data: {
        userId: userA, email: "a1@iso.example", host: "h", port: 587, security: "starttls",
        usernameEncrypted: "u", passwordEncrypted: "p", imapHost: null, imapStatus: "unconfigured",
      },
    });
    await prisma.smtpAccount.create({
      data: {
        userId: userB, email: "b1@iso.example", host: "h", port: 587, security: "starttls",
        usernameEncrypted: "u", passwordEncrypted: "p", imapHost: null, imapStatus: "unconfigured",
      },
    });

    const rows = await mailboxHealth.listMailboxHealth({ userId: userA });
    expect(rows.map((r) => r.email)).toEqual(["a1@iso.example"]);
  });

  it("marks an SMTP mailbox with no IMAP as reply-sync unavailable", async () => {
    const user = (await prisma.user.create({ data: { email: "iso-c@test.example", name: "C", passwordHash: "x" } })).id;
    await prisma.smtpAccount.create({
      data: {
        userId: user, email: "c1@iso.example", host: "h", port: 587, security: "starttls",
        usernameEncrypted: "u", passwordEncrypted: "p", imapHost: null, imapStatus: "unconfigured",
      },
    });
    const rows = await mailboxHealth.listMailboxHealth({ userId: user });
    expect(rows[0].replySyncNote).toMatch(/not configured/i);
  });
});

describe("listMailboxHealth accepted-send denominator", () => {
  beforeEach(async () => {
    clearDnsCache();
    dnsMock.resolveTxt.mockResolvedValue([]);
    dnsMock.resolveMx.mockResolvedValue([]);
    await prisma.bounceEvent.deleteMany({});
    await prisma.campaignRecipient.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.smtpAccount.deleteMany({});
    await prisma.user.deleteMany({});
  });

  it("counts EVERY accepted send in the window, not just the latest row", async () => {
    const user = (await prisma.user.create({ data: { email: "acc@test.example", name: "A", passwordHash: "x" } })).id;
    const account = await createSmtpAccount(prisma, user, { email: "acc-mbox@iso.example" });
    const campaign = await prisma.campaign.create({ data: { userId: user, name: "C" } });

    const now = new Date();
    await prisma.campaignRecipient.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        campaignId: campaign.id,
        recipient: `r${i}@test.example`,
        status: "sent",
        smtpAccountId: account.id,
        sentAt: now,
      })),
    });
    // One send outside the window must not be counted.
    await prisma.campaignRecipient.create({
      data: {
        campaignId: campaign.id,
        recipient: "old@test.example",
        status: "sent",
        smtpAccountId: account.id,
        sentAt: new Date(Date.now() - 60 * 86_400_000),
      },
    });

    const rows = await mailboxHealth.listMailboxHealth({
      userId: user,
      since: new Date(Date.now() - 14 * 86_400_000),
    });
    expect(rows).toHaveLength(1);
    // Regression: this used to be the row count of a `take: 1` probe (always 0/1).
    expect(rows[0].signals.accepted).toBe(5);
    expect(rows[0].signals.attemptedBounces).toBe(5);
    expect(rows[0].lastSend).not.toBeNull();
  });

  it("scores a mailbox once it passes the minimum accepted sends", async () => {
    // Healthy DNS so the only variable under test is the accepted-send count.
    dnsMock.resolveTxt.mockImplementation((name: string) => {
      if (name === "iso.example") return Promise.resolve([["v=spf1 -all"]]);
      if (name === "default._domainkey.iso.example") return Promise.resolve([["v=DKIM1; p=abc"]]);
      if (name === "_dmarc.iso.example") return Promise.resolve([["v=DMARC1; p=reject"]]);
      return Promise.resolve([]);
    });
    dnsMock.resolveMx.mockResolvedValue([{ exchange: "mx.iso.example", priority: 10 }]);

    const user = (await prisma.user.create({ data: { email: "score@test.example", name: "S", passwordHash: "x" } })).id;
    const account = await createSmtpAccount(prisma, user, { email: "score-mbox@iso.example" });
    const campaign = await prisma.campaign.create({ data: { userId: user, name: "C" } });
    const count = 50;
    await prisma.campaignRecipient.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        campaignId: campaign.id,
        recipient: `s${i}@test.example`,
        status: "sent",
        smtpAccountId: account.id,
        sentAt: new Date(),
      })),
    });

    const rows = await mailboxHealth.listMailboxHealth({ userId: user });
    expect(rows[0].signals.accepted).toBe(count);
    // 50 clean sends is above the default minimum (30) → a real score, not "insufficient".
    expect(rows[0].health.level).not.toBe("insufficient");
    expect(rows[0].health.score).toBe(100);
  });
});
