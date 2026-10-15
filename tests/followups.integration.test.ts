/**
 * Follow-up sequences — integration tests.
 *
 * Runs against a REAL throwaway Postgres (tests/helpers/test-db.ts) because
 * every claim here is about stored rows: the (recipientId, stepNumber) unique
 * constraint, the atomic pending→sending claim, "step N+1 only after N is
 * sent", and the filters/aggregates the UI reads. A mock would simply agree
 * with whatever it was written to agree with.
 *
 * NO REAL EMAIL IS SENT: the user's settings run in `sendMode: "test"`, so
 * `processDueFollowUps` exercises the whole path (claim → build → mark sent →
 * schedule next) but stops short of the provider, exactly as the live worker
 * does for a test-mode campaign.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import {
  createUser,
  createSmtpAccount,
  createTemplate,
  createCampaign,
  setPermissiveSendSettings,
} from "./helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let service: typeof import("@/lib/followups/service");
let worker: typeof import("@/lib/followups/worker");
let tracking: typeof import("@/lib/analytics/tracking");

let userId: string;
let seq = 0;
const uniq = (p: string) => `${p}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  service = await import("@/lib/followups/service");
  worker = await import("@/lib/followups/worker");
  tracking = await import("@/lib/analytics/tracking");
  userId = (await createUser(prisma, "followup-owner@test.example")).id;
  await setPermissiveSendSettings(prisma, userId);
  // Test mode: the worker walks its full path but never calls a provider.
  await prisma.sendSettings.update({ where: { userId }, data: { sendMode: "test" } });
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

async function resetState(): Promise<void> {
  await prisma.followUpJob.deleteMany({});
  await prisma.followUpStep.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.emailReplyEvent.deleteMany({});
  await prisma.bounceEvent.deleteMany({});
  await prisma.emailOpenEvent.deleteMany({});
  await prisma.emailClickEvent.deleteMany({});
  await prisma.suppression.deleteMany({});
  await prisma.emailTemplate.deleteMany({});
  await prisma.dailySendCounter.deleteMany({});
  await setPermissiveSendSettings(prisma, userId);
  await prisma.sendSettings.update({ where: { userId }, data: { sendMode: "test" } });
}

beforeEach(resetState);

const MIN = 60_000;

async function makeCampaign(opts: {
  status?: string;
  followUpEnabled?: boolean;
  trackingEnabled?: boolean;
  steps?: Array<{ templateId: string; delayDays: number }>;
} = {}) {
  const account = await createSmtpAccount(prisma, userId);
  const template = await createTemplate(prisma, userId);
  const campaign = await createCampaign(prisma, userId, {
    status: opts.status ?? "active",
    templateId: template.id,
    smtpAccountId: account.id,
  });
  await prisma.campaign.update({
    where: { id: campaign.id },
    data: {
      followUpEnabled: opts.followUpEnabled ?? true,
      trackingEnabled: opts.trackingEnabled ?? false,
    },
  });
  if (opts.steps && opts.steps.length > 0) {
    await service.replaceFollowUpSteps(campaign.id, opts.steps);
  }
  return { account, template, campaign };
}

async function makeRecipient(
  campaignId: string,
  accountId: string,
  opts: { status?: string; trackingId?: string; email?: string } = {},
) {
  // Created directly (not via createRecipients, which returns EVERY recipient
  // of the campaign) so two calls always yield two distinct recipients.
  return prisma.campaignRecipient.create({
    data: {
      campaignId,
      recipient: opts.email ?? `${uniq("rec")}@example.com`,
      status: opts.status ?? "sent",
      smtpAccountId: accountId,
      sentAt: (opts.status ?? "sent") === "sent" ? new Date() : null,
      ...(opts.trackingId ? { trackingId: opts.trackingId } : {}),
    },
  });
}

async function makeJob(
  campaignId: string,
  recipientId: string,
  stepNumber: number,
  opts: { status?: string; scheduledFor?: Date; subject?: string } = {},
) {
  const step = await prisma.followUpStep.findFirst({ where: { campaignId, stepNumber } });
  return prisma.followUpJob.create({
    data: {
      campaignId,
      recipientId,
      stepNumber,
      status: opts.status ?? "pending",
      scheduledFor: opts.scheduledFor ?? new Date(Date.now() - MIN),
      subject: opts.subject,
      followUpStepId: step?.id ?? null,
    },
  });
}

async function addReply(opts: {
  campaignId: string;
  recipientId: string;
  accountId: string;
  matched: boolean;
  followUpStep?: number | null;
}) {
  return prisma.emailReplyEvent.create({
    data: {
      userId,
      campaignId: opts.campaignId,
      recipientId: opts.recipientId,
      provider: "imap",
      providerAccountId: opts.accountId,
      externalId: uniq("ext"),
      sender: "lead@example.com",
      subject: "Re: hello",
      receivedAt: new Date(),
      matched: opts.matched,
      followUpStep: opts.followUpStep ?? null,
    },
  });
}

async function addBounce(campaignId: string, recipientId: string, kind: string) {
  return prisma.bounceEvent.create({
    data: {
      userId,
      campaignId,
      recipientId,
      provider: "smtp",
      kind,
      source: "smtp_rejected",
      dedupeKey: uniq("b"),
    },
  });
}

// ===========================================================================
// 1. Scheduling
// ===========================================================================

describe("follow-up scheduling", () => {
  it("schedules nothing while the sequence is disabled, then schedules step 1 anchored to the initial send", async () => {
    const { campaign } = await makeCampaign({ followUpEnabled: false, steps: [] });
    const tpl = await createTemplate(prisma, userId);
    await service.replaceFollowUpSteps(campaign.id, [{ templateId: tpl.id, delayDays: 14 }]);

    const rec = await makeRecipient(campaign.id, campaign.smtpAccountId!);
    const sentAt = new Date("2026-10-01T09:00:00.000Z");

    // Disabled => no job, regardless of configuration.
    expect(await service.createFirstFollowUpJob({ campaignId: campaign.id, recipientId: rec.id, sentAt })).toBeNull();
    expect(await prisma.followUpJob.count({ where: { recipientId: rec.id } })).toBe(0);

    // Enabled => step 1 is scheduled exactly 14 days after the initial send.
    await prisma.campaign.update({ where: { id: campaign.id }, data: { followUpEnabled: true } });
    const scheduled = await service.createFirstFollowUpJob({ campaignId: campaign.id, recipientId: rec.id, sentAt });
    expect(scheduled?.toISOString()).toBe("2026-10-15T09:00:00.000Z");

    // Idempotent: a re-run can never create a second job for the same step.
    await service.createFirstFollowUpJob({ campaignId: campaign.id, recipientId: rec.id, sentAt });
    expect(await prisma.followUpJob.count({ where: { recipientId: rec.id, stepNumber: 1 } })).toBe(1);
  });
});

// ===========================================================================
// 2. Worker advancement — one step at a time, anchored to actual sends
// ===========================================================================

describe("processDueFollowUps — advancement", () => {
  it("sends step 1 in test mode and only then schedules step 2 from step 1's actual send time", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      steps: [{ templateId: t1.id, delayDays: 14 }, { templateId: t2.id, delayDays: 14 }],
    });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);

    const processed = await worker.processDueFollowUps();
    expect(processed).toBe(1);

    const job1 = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id, stepNumber: 1 } });
    expect(job1.status).toBe("sent");
    expect(job1.attempts).toBe(1);
    expect(job1.provider).toBe("smtp");
    expect(job1.mailboxId).toBe(account.id);
    expect(job1.sentAt).not.toBeNull();

    const job2 = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id, stepNumber: 2 } });
    expect(job2.status).toBe("pending");
    const expected = job1.sentAt!.getTime() + 14 * 86_400_000;
    expect(Math.abs(job2.scheduledFor.getTime() - expected)).toBeLessThan(5_000);
    expect(await prisma.followUpJob.count({ where: { recipientId: rec.id } })).toBe(2);
  });

  it("does not send a job that is not yet due", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1, { scheduledFor: new Date(Date.now() + 3 * 86_400_000) });

    expect(await worker.processDueFollowUps()).toBe(0);
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("pending");
    expect(job.attempts).toBe(0);
  });

  it("defers (never sends ahead of) the initial email and does not count an attempt", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id, { status: "pending" });
    await makeJob(campaign.id, rec.id, 1);

    await worker.processDueFollowUps();
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("pending");
    expect(job.attempts).toBe(0);
  });

  it("does not process jobs for a campaign that is not active", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      status: "paused",
      steps: [{ templateId: t1.id, delayDays: 14 }],
    });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);

    expect(await worker.processDueFollowUps()).toBe(0);
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("pending");
  });

  it("sends exactly once when two worker ticks run concurrently (no duplicate)", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);

    await Promise.all([worker.processDueFollowUps(), worker.processDueFollowUps()]);

    const jobs = await prisma.followUpJob.findMany({ where: { recipientId: rec.id, stepNumber: 1 } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("sent");
    expect(jobs[0].attempts).toBe(1);
  });
});

// ===========================================================================
// 3. Stop conditions
// ===========================================================================

describe("processDueFollowUps — stop conditions", () => {
  it("cancels the pending step AND the rest of the sequence on a genuine reply", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);
    await addReply({ campaignId: campaign.id, recipientId: rec.id, accountId: account.id, matched: true });

    await worker.processDueFollowUps();
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("cancelled");
    expect(job.cancelledReason).toBe("replied");
  });

  it("does NOT stop on an unmatched reply (auto-reply / out-of-office / DSN)", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);
    await addReply({ campaignId: campaign.id, recipientId: rec.id, accountId: account.id, matched: false });

    await worker.processDueFollowUps();
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("sent");
  });

  it("stops on a hard bounce but keeps going on a soft bounce", async () => {
    const t1 = await createTemplate(prisma, userId);

    // soft bounce => still sent
    {
      const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
      const rec = await makeRecipient(campaign.id, account.id);
      await makeJob(campaign.id, rec.id, 1);
      await addBounce(campaign.id, rec.id, "soft");
      await worker.processDueFollowUps();
      const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
      expect(job.status).toBe("sent");
    }

    // hard bounce => cancelled
    {
      const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
      const rec = await makeRecipient(campaign.id, account.id);
      await makeJob(campaign.id, rec.id, 1);
      await addBounce(campaign.id, rec.id, "hard");
      await worker.processDueFollowUps();
      const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
      expect(job.status).toBe("cancelled");
      expect(job.cancelledReason).toBe("bounced");
    }
  });

  it("stops when the recipient is suppressed (unsubscribed), case-insensitively", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id, { email: "Mixed.Case@Example.com" });
    await makeJob(campaign.id, rec.id, 1);
    await prisma.suppression.create({ data: { userId, email: "mixed.case@example.com" } });

    await worker.processDueFollowUps();
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("cancelled");
    expect(job.cancelledReason).toBe("suppressed");
  });

  it("honours a durable manual stop, blocks future steps, and clears on resume", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      steps: [{ templateId: t1.id, delayDays: 14 }, { templateId: t2.id, delayDays: 14 }],
    });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);

    const cancelled = await service.stopRecipientFollowUps(rec.id, "manual");
    expect(cancelled).toBe(1);
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("cancelled");
    expect(job.cancelledReason).toBe("manual");

    // The stop is durable: no NEW job can be scheduled while it holds.
    expect(
      await service.scheduleFollowUpStep({
        campaignId: campaign.id,
        recipientId: rec.id,
        stepNumber: 2,
        sentAt: new Date(),
      }),
    ).toBeNull();

    await service.resumeRecipientFollowUps(rec.id);
    expect(
      await service.scheduleFollowUpStep({
        campaignId: campaign.id,
        recipientId: rec.id,
        stepNumber: 2,
        sentAt: new Date(),
      }),
    ).not.toBeNull();
  });

  it("setFollowUpEnabled(false) cancels every pending job", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1);

    await service.setFollowUpEnabled(campaign.id, false);
    const job = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id } });
    expect(job.status).toBe("cancelled");
  });

  it("cancelRemainingFollowUps cancels pending jobs but never touches a sent one", async () => {
    const t1 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const r1 = await makeRecipient(campaign.id, account.id);
    const r2 = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, r1.id, 1, { status: "sent", subject: "kept" });
    await makeJob(campaign.id, r1.id, 2);
    await makeJob(campaign.id, r2.id, 1);

    const count = await service.cancelRemainingFollowUps({ campaignId: campaign.id, reason: "campaign_cancelled" });
    expect(count).toBe(2);
    const kept = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: r1.id, stepNumber: 1 } });
    expect(kept.status).toBe("sent");
    expect(kept.subject).toBe("kept");
  });
});

// ===========================================================================
// 4. Configuration changes never alter already-sent emails
// ===========================================================================

describe("replaceFollowUpSteps", () => {
  it("repoints configuration but leaves an already-sent job's content untouched", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({ steps: [{ templateId: t1.id, delayDays: 14 }] });
    const rec = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, rec.id, 1, { status: "sent", subject: "Original subject" });

    await service.replaceFollowUpSteps(campaign.id, [{ templateId: t2.id, delayDays: 21 }]);

    const steps = await prisma.followUpStep.findMany({ where: { campaignId: campaign.id } });
    expect(steps).toHaveLength(1);
    expect(steps[0].templateId).toBe(t2.id);
    expect(steps[0].delayDays).toBe(21);

    const sent = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id, stepNumber: 1 } });
    expect(sent.status).toBe("sent");
    expect(sent.subject).toBe("Original subject");
  });
});

// ===========================================================================
// 5. Reporting — overview, recipient rows, per-step stats, split analytics
// ===========================================================================

describe("follow-up reporting", () => {
  it("summarises the sequence and applies each recipient filter from real rows", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      steps: [{ templateId: t1.id, delayDays: 14 }, { templateId: t2.id, delayDays: 14 }],
    });
    const completed = await makeRecipient(campaign.id, account.id, { email: "d@example.com" });
    const replied = await makeRecipient(campaign.id, account.id, { email: "b@example.com" });
    const failed = await makeRecipient(campaign.id, account.id, { email: "c@example.com" });
    const pending = await makeRecipient(campaign.id, account.id, { email: "a@example.com" });

    await makeJob(campaign.id, completed.id, 1, { status: "sent" });
    await makeJob(campaign.id, completed.id, 2, { status: "sent" });
    await makeJob(campaign.id, replied.id, 1, { status: "cancelled" });
    await makeJob(campaign.id, failed.id, 1, { status: "failed" });
    await makeJob(campaign.id, pending.id, 1, { status: "pending", scheduledFor: new Date(Date.now() + MIN) });
    await addReply({ campaignId: campaign.id, recipientId: replied.id, accountId: account.id, matched: true });

    const overview = await service.getFollowUpOverview(campaign.id);
    expect(overview).toMatchObject({
      configuredSteps: 2,
      totalScheduled: 5,
      sent: 2,
      pending: 1,
      failed: 1,
      cancelled: 1,
      completedSequences: 1,
      recipientsReplied: 1,
    });

    const ids = async (filter: Parameters<typeof service.getFollowUpRecipientRows>[1]) =>
      (await service.getFollowUpRecipientRows(campaign.id, filter)).map((r) => r.recipientId).sort();

    expect(await ids("completed")).toEqual([completed.id]);
    expect(await ids("replied")).toEqual([replied.id]);
    expect(await ids("failed")).toEqual([failed.id]);
    expect(await ids("cancelled")).toEqual([replied.id]);
    expect(await ids("pending")).toEqual([pending.id]);
    expect(await ids("active")).toEqual([pending.id]);
    expect(await ids("all")).toHaveLength(4);
  });

  it("attributes opens/clicks/replies/bounces to the correct step and splits initial vs follow-up", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      steps: [{ templateId: t1.id, delayDays: 14 }, { templateId: t2.id, delayDays: 14 }],
    });
    const r1 = await makeRecipient(campaign.id, account.id);
    const r2 = await makeRecipient(campaign.id, account.id);
    await makeJob(campaign.id, r1.id, 1, { status: "sent" });
    await makeJob(campaign.id, r1.id, 2, { status: "sent" });

    const open = (recipientId: string, followUpStep: number | null) =>
      prisma.emailOpenEvent.create({ data: { userId, campaignId: campaign.id, recipientId, provider: "smtp", followUpStep } });
    const click = (recipientId: string, followUpStep: number | null) =>
      prisma.emailClickEvent.create({
        data: { userId, campaignId: campaign.id, recipientId, provider: "smtp", destination: "https://x.example", followUpStep },
      });

    await open(r1.id, 1);
    await open(r1.id, 1); // second open, same recipient => unique stays 1
    await open(r1.id, 2);
    await open(r2.id, null); // initial-email open
    await click(r1.id, 1);
    await prisma.emailReplyEvent.create({
      data: {
        userId,
        campaignId: campaign.id,
        recipientId: r1.id,
        provider: "imap",
        providerAccountId: account.id,
        externalId: uniq("ext"),
        sender: "lead@example.com",
        receivedAt: new Date(),
        matched: true,
        followUpStep: 1,
      },
    });
    await prisma.bounceEvent.create({
      data: { userId, campaignId: campaign.id, recipientId: r1.id, provider: "smtp", kind: "hard", source: "smtp_rejected", dedupeKey: uniq("b"), followUpStep: 1 },
    });

    const stats = await service.getFollowUpStepStats(campaign.id);
    const s1 = stats.find((s) => s.stepNumber === 1)!;
    const s2 = stats.find((s) => s.stepNumber === 2)!;
    expect(s1).toMatchObject({ sent: 1, opens: 2, uniqueOpens: 1, clicks: 1, replies: 1, bounces: 1 });
    expect(s2).toMatchObject({ sent: 1, opens: 1, uniqueOpens: 1, clicks: 0, replies: 0, bounces: 0 });

    const analytics = await service.getFollowUpAnalytics(campaign.id);
    expect(analytics.initial).toMatchObject({ opens: 1, uniqueOpens: 1, clicks: 0, replies: 0, bounces: 0 });
    expect(analytics.followUp).toMatchObject({ opens: 3, uniqueOpens: 1, clicks: 1, replies: 1, bounces: 1 });
    expect(analytics.combined).toMatchObject({ opens: 4, uniqueOpens: 2, clicks: 1, replies: 1, bounces: 1 });
  });
});

// ===========================================================================
// 6. Threading
// ===========================================================================

describe("follow-up threading", () => {
  it("answers the previous message: step 2's In-Reply-To is step 1's follow-up Message-ID", async () => {
    const t1 = await createTemplate(prisma, userId);
    const t2 = await createTemplate(prisma, userId);
    const { campaign, account } = await makeCampaign({
      trackingEnabled: true,
      steps: [{ templateId: t1.id, delayDays: 14 }, { templateId: t2.id, delayDays: 14 }],
    });
    const token = tracking.generateTrackingId();
    const rec = await makeRecipient(campaign.id, account.id, { trackingId: token });

    await makeJob(campaign.id, rec.id, 1);
    await worker.processDueFollowUps(); // send step 1

    const job1 = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id, stepNumber: 1 } });
    expect(job1.messageId).toBe(tracking.followUpMessageId(token, 1, account.email));

    // Make step 2 due and send it.
    await prisma.followUpJob.updateMany({
      where: { recipientId: rec.id, stepNumber: 2 },
      data: { scheduledFor: new Date(Date.now() - MIN) },
    });
    await worker.processDueFollowUps();

    const job2 = await prisma.followUpJob.findFirstOrThrow({ where: { recipientId: rec.id, stepNumber: 2 } });
    expect(job2.status).toBe("sent");
    expect(job2.messageId).toBe(tracking.followUpMessageId(token, 2, account.email));
    // Threads onto the preceding follow-up, which itself replied to the initial.
    expect(job2.inReplyTo).toBe(job1.messageId);
  });
});
