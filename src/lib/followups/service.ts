/**
 * Database operations for follow-up sequences.
 *
 * Split from the worker so the API (config, controls, reporting) and the worker
 * share exactly one implementation of "how a sequence is created, advanced,
 * cancelled and reported". No sending happens here.
 */

import { prisma } from "@/lib/prisma";
import {
  clampDelayDays,
  nextScheduledFor,
  normalizeFollowUpSteps,
  type FollowUpStepConfig,
} from "@/lib/followups/plan";

export const FOLLOWUP_JOB_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type FollowUpJobStatus = (typeof FOLLOWUP_JOB_STATUSES)[number];

export interface FollowUpStepRow {
  id: string;
  stepNumber: number;
  templateId: string | null;
  delayDays: number;
}

/** Ordered step configuration for a campaign (empty when none configured). */
export async function loadFollowUpSteps(campaignId: string): Promise<FollowUpStepRow[]> {
  const rows = await prisma.followUpStep.findMany({
    where: { campaignId },
    orderBy: { stepNumber: "asc" },
    select: { id: true, stepNumber: true, templateId: true, delayDays: true },
  });
  return rows.map((r) => ({ ...r, delayDays: clampDelayDays(r.delayDays) }));
}

/**
 * Replace a campaign's sequence configuration in one transaction. Pending jobs
 * are re-pointed at the (possibly new) step row; their `scheduledFor` is left
 * untouched because it was anchored to a real send — changing the delay only
 * affects steps that have not been created yet. Already-SENT jobs are never
 * modified (what was sent stays sent).
 */
export async function replaceFollowUpSteps(
  campaignId: string,
  input: unknown,
): Promise<FollowUpStepConfig[]> {
  const steps = normalizeFollowUpSteps(input);
  await prisma.$transaction(async (tx) => {
    await tx.followUpStep.deleteMany({ where: { campaignId } });
    if (steps.length > 0) {
      await tx.followUpStep.createMany({
        data: steps.map((s) => ({
          campaignId,
          stepNumber: s.stepNumber,
          templateId: s.templateId,
          delayDays: s.delayDays,
        })),
      });
      const created = await tx.followUpStep.findMany({
        where: { campaignId },
        select: { id: true, stepNumber: true },
      });
      const byNumber = new Map(created.map((c) => [c.stepNumber, c.id]));
      for (const c of created) {
        await tx.followUpJob.updateMany({
          where: { campaignId, stepNumber: c.stepNumber, status: "pending" },
          data: { followUpStepId: byNumber.get(c.stepNumber) ?? null },
        });
      }
    }
  });
  return steps;
}

/** Turn the feature on/off for a campaign. Disabling cancels pending jobs. */
export async function setFollowUpEnabled(campaignId: string, enabled: boolean): Promise<void> {
  await prisma.campaign.update({ where: { id: campaignId }, data: { followUpEnabled: enabled } });
  if (!enabled) await cancelRemainingFollowUps({ campaignId, reason: "campaign_cancelled" });
}

export async function setSequencePaused(campaignId: string, paused: boolean): Promise<void> {
  await prisma.campaign.update({ where: { id: campaignId }, data: { followUpPaused: paused } });
}

async function canScheduleForRecipient(campaignId: string, recipientId: string): Promise<boolean> {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { followUpEnabled: true },
  });
  if (!campaign?.followUpEnabled) return false;
  const recipient = await prisma.campaignRecipient.findUnique({
    where: { id: recipientId },
    select: { followUpStoppedAt: true },
  });
  return Boolean(recipient) && recipient!.followUpStoppedAt === null;
}

/**
 * Create the job for the NEXT step after a successful send. Idempotent via the
 * (recipientId, stepNumber) unique constraint, so a re-processed tick can never
 * create a duplicate. Returns the scheduled time, or null when there is no next
 * step / the sequence is stopped.
 */
export async function scheduleFollowUpStep(params: {
  campaignId: string;
  recipientId: string;
  stepNumber: number;
  /** Successful send time of the PRECEDING message (anchor for the delay). */
  sentAt: Date;
}): Promise<Date | null> {
  if (!(await canScheduleForRecipient(params.campaignId, params.recipientId))) return null;
  const steps = await loadFollowUpSteps(params.campaignId);
  const step = steps.find((s) => s.stepNumber === params.stepNumber);
  if (!step) return null; // sequence complete

  const scheduledFor = nextScheduledFor(params.sentAt, step.delayDays);
  await prisma.followUpJob.createMany({
    data: [
      {
        campaignId: params.campaignId,
        recipientId: params.recipientId,
        stepNumber: step.stepNumber,
        status: "pending",
        scheduledFor,
        followUpStepId: step.id,
      },
    ],
    skipDuplicates: true,
  });
  return scheduledFor;
}

/** Convenience: schedule step 1 after the initial campaign email is accepted. */
export async function createFirstFollowUpJob(params: {
  campaignId: string;
  recipientId: string;
  sentAt: Date;
}): Promise<Date | null> {
  return scheduleFollowUpStep({ ...params, stepNumber: 1 });
}

/**
 * Cancel every PENDING follow-up job (for a campaign, or one recipient).
 * In-flight (`sending`) jobs are left to the worker, which re-checks
 * eligibility after claiming and cancels itself if the stop still applies.
 */
export async function cancelRemainingFollowUps(params: {
  campaignId: string;
  recipientId?: string;
  reason: string;
}): Promise<number> {
  const res = await prisma.followUpJob.updateMany({
    where: {
      campaignId: params.campaignId,
      ...(params.recipientId ? { recipientId: params.recipientId } : {}),
      status: "pending",
    },
    data: { status: "cancelled", cancelledReason: params.reason },
  });
  return res.count;
}

/** Durable manual stop for one recipient (cancels pending and blocks future steps). */
export async function stopRecipientFollowUps(recipientId: string, reason = "manual"): Promise<number> {
  const recipient = await prisma.campaignRecipient.findUnique({
    where: { id: recipientId },
    select: { campaignId: true },
  });
  if (!recipient) return 0;
  await prisma.campaignRecipient.update({
    where: { id: recipientId },
    data: { followUpStoppedAt: new Date(), followUpStopReason: reason },
  });
  return cancelRemainingFollowUps({ campaignId: recipient.campaignId, recipientId, reason });
}

/** Clear a manual stop so future steps can be scheduled again. */
export async function resumeRecipientFollowUps(recipientId: string): Promise<void> {
  await prisma.campaignRecipient.update({
    where: { id: recipientId },
    data: { followUpStoppedAt: null, followUpStopReason: null },
  });
}

export interface FollowUpOverview {
  configuredSteps: number;
  totalScheduled: number;
  sent: number;
  pending: number;
  sending: number;
  failed: number;
  cancelled: number;
  skipped: number;
  recipientsReplied: number;
  completedSequences: number;
}

export async function getFollowUpOverview(campaignId: string): Promise<FollowUpOverview> {
  const steps = await loadFollowUpSteps(campaignId);
  const counts = await prisma.followUpJob.groupBy({
    by: ["status"],
    where: { campaignId },
    _count: { _all: true },
  });
  const byStatus = new Map(counts.map((c) => [c.status, c._count._all]));
  const totalScheduled = counts.reduce((acc, c) => acc + c._count._all, 0);

  const replied = await prisma.emailReplyEvent.findMany({
    where: { campaignId, matched: true, recipientId: { not: null } },
    select: { recipientId: true },
    distinct: ["recipientId"],
  });

  let completedSequences = 0;
  const lastStep = steps.length > 0 ? steps[steps.length - 1].stepNumber : 0;
  if (lastStep > 0) {
    completedSequences = await prisma.followUpJob.count({
      where: { campaignId, stepNumber: lastStep, status: "sent" },
    });
  }

  return {
    configuredSteps: steps.length,
    totalScheduled,
    sent: byStatus.get("sent") ?? 0,
    pending: byStatus.get("pending") ?? 0,
    sending: byStatus.get("sending") ?? 0,
    failed: byStatus.get("failed") ?? 0,
    cancelled: byStatus.get("cancelled") ?? 0,
    skipped: byStatus.get("skipped") ?? 0,
    recipientsReplied: replied.length,
    completedSequences,
  };
}

export type FollowUpRowFilter =
  | "all"
  | "active"
  | "completed"
  | "replied"
  | "cancelled"
  | "failed"
  | "pending";

export interface FollowUpJobCell {
  stepNumber: number;
  status: string;
  scheduledFor: string;
  sentAt: string | null;
  mailboxId: string | null;
  provider: string | null;
  subject: string | null;
  lastError: string | null;
  cancelledReason: string | null;
}

export interface FollowUpRecipientRow {
  recipientId: string;
  email: string;
  initialStatus: string;
  initialSentAt: string | null;
  replied: boolean;
  steps: FollowUpJobCell[];
}

/**
 * Recipient-level follow-up table. One row per recipient that has at least one
 * follow-up job. `filter` implements the campaign detail tab's filters using
 * real database values only.
 */
export async function getFollowUpRecipientRows(
  campaignId: string,
  filter: FollowUpRowFilter = "all",
  limit = 200,
): Promise<FollowUpRecipientRow[]> {
  const steps = await loadFollowUpSteps(campaignId);
  const lastStep = steps.length > 0 ? steps[steps.length - 1].stepNumber : 0;

  const jobs = await prisma.followUpJob.findMany({
    where: { campaignId },
    orderBy: [{ createdAt: "asc" }],
    take: 5000,
    include: {
      recipient: { select: { id: true, recipient: true, status: true, sentAt: true } },
    },
  });

  const replies = await prisma.emailReplyEvent.findMany({
    where: { campaignId, matched: true, recipientId: { not: null } },
    select: { recipientId: true },
  });
  const repliedSet = new Set(replies.map((r) => r.recipientId!).filter(Boolean));

  const byRecipient = new Map<string, FollowUpRecipientRow>();
  for (const job of jobs) {
    const rec = job.recipient;
    if (!rec) continue;
    let row = byRecipient.get(rec.id);
    if (!row) {
      row = {
        recipientId: rec.id,
        email: rec.recipient,
        initialStatus: rec.status,
        initialSentAt: rec.sentAt ? rec.sentAt.toISOString() : null,
        replied: repliedSet.has(rec.id),
        steps: [],
      };
      byRecipient.set(rec.id, row);
    }
    row.steps.push({
      stepNumber: job.stepNumber,
      status: job.status,
      scheduledFor: job.scheduledFor.toISOString(),
      sentAt: job.sentAt ? job.sentAt.toISOString() : null,
      mailboxId: job.mailboxId,
      provider: job.provider,
      subject: job.subject,
      lastError: job.lastError,
      cancelledReason: job.cancelledReason,
    });
  }

  const rows = Array.from(byRecipient.values()).map((r) => ({
    ...r,
    steps: r.steps.sort((a, b) => a.stepNumber - b.stepNumber),
  }));

  const matches = (r: FollowUpRecipientRow): boolean => {
    switch (filter) {
      case "active":
        return r.steps.some((s) => s.status === "pending" || s.status === "sending") && !r.replied;
      case "completed":
        return lastStep > 0 && r.steps.some((s) => s.stepNumber === lastStep && s.status === "sent");
      case "replied":
        return r.replied;
      case "cancelled":
        return r.steps.some((s) => s.status === "cancelled" || s.status === "skipped");
      case "failed":
        return r.steps.some((s) => s.status === "failed");
      case "pending":
        return r.steps.some((s) => s.status === "pending");
      default:
        return true;
    }
  };

  rows.sort((a, b) => a.email.localeCompare(b.email));
  return rows.filter(matches).slice(0, limit);
}

export interface FollowUpStepStats {
  stepNumber: number;
  sent: number;
  pending: number;
  failed: number;
  cancelled: number;
  opens: number;
  uniqueOpens: number;
  clicks: number;
  replies: number;
  bounces: number;
}

export interface FollowUpSplit {
  opens: number;
  uniqueOpens: number;
  clicks: number;
  uniqueClicks: number;
  replies: number;
  bounces: number;
}

export interface FollowUpAnalytics {
  /** Events attributed to the original campaign email (followUpStep IS NULL). */
  initial: FollowUpSplit;
  /** Events attributed to any follow-up step. */
  followUp: FollowUpSplit;
  /** Every tracked event for the campaign (initial + follow-ups). */
  combined: FollowUpSplit;
}

async function splitFor(campaignId: string, followUp: boolean): Promise<FollowUpSplit> {
  const stepWhere = followUp ? { not: null } : null;
  const base: { campaignId: string; followUpStep: null | { not: null } } = {
    campaignId,
    followUpStep: stepWhere,
  };
  const [opens, uniqueOpens, clicks, uniqueClicks, replies, bounces] = await Promise.all([
    prisma.emailOpenEvent.count({ where: base }),
    prisma.emailOpenEvent.findMany({
      where: base,
      select: { recipientId: true },
      distinct: ["recipientId"],
    }),
    prisma.emailClickEvent.count({ where: base }),
    prisma.emailClickEvent.findMany({
      where: base,
      select: { recipientId: true },
      distinct: ["recipientId"],
    }),
    prisma.emailReplyEvent.count({ where: { ...base, matched: true } }),
    prisma.bounceEvent.count({ where: base }),
  ]);
  return {
    opens,
    uniqueOpens: uniqueOpens.length,
    clicks,
    uniqueClicks: uniqueClicks.length,
    replies,
    bounces,
  };
}

/** Distinguishes initial-email vs follow-up performance, plus combined totals. */
export async function getFollowUpAnalytics(campaignId: string): Promise<FollowUpAnalytics> {
  const [initial, followUp] = await Promise.all([
    splitFor(campaignId, false),
    splitFor(campaignId, true),
  ]);
  const combined: FollowUpSplit = {
    opens: initial.opens + followUp.opens,
    uniqueOpens: initial.uniqueOpens + followUp.uniqueOpens,
    clicks: initial.clicks + followUp.clicks,
    uniqueClicks: initial.uniqueClicks + followUp.uniqueClicks,
    replies: initial.replies + followUp.replies,
    bounces: initial.bounces + followUp.bounces,
  };
  return { initial, followUp, combined };
}


/** Per-step performance (sent/pending/failed + opens/clicks/replies/bounces). */
export async function getFollowUpStepStats(campaignId: string): Promise<FollowUpStepStats[]> {
  const steps = await loadFollowUpSteps(campaignId);
  if (steps.length === 0) return [];

  const [jobs, opens, clicks, replies, bounces] = await Promise.all([
    prisma.followUpJob.groupBy({
      by: ["stepNumber", "status"],
      where: { campaignId },
      _count: { _all: true },
    }),
    prisma.emailOpenEvent.groupBy({
      by: ["followUpStep"],
      where: { campaignId, followUpStep: { not: null } },
      _count: { _all: true },
    }),
    prisma.emailClickEvent.groupBy({
      by: ["followUpStep"],
      where: { campaignId, followUpStep: { not: null } },
      _count: { _all: true },
    }),
    prisma.emailReplyEvent.groupBy({
      by: ["followUpStep"],
      where: { campaignId, matched: true, followUpStep: { not: null } },
      _count: { _all: true },
    }),
    prisma.bounceEvent.groupBy({
      by: ["followUpStep"],
      where: { campaignId, followUpStep: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const uniqueOpenRows = await prisma.emailOpenEvent.findMany({
    where: { campaignId, followUpStep: { not: null } },
    select: { followUpStep: true, recipientId: true },
    distinct: ["followUpStep", "recipientId"],
  });

  const countByStep = (rows: { followUpStep: number | null; _count: { _all: number } }[]) => {
    const map = new Map<number, number>();
    for (const r of rows) if (r.followUpStep !== null) map.set(r.followUpStep, r._count._all);
    return map;
  };
  const openCounts = countByStep(opens);
  const clickCounts = countByStep(clicks);
  const replyCounts = countByStep(replies);
  const bounceCounts = countByStep(bounces);
  const uniqueOpenCounts = new Map<number, number>();
  for (const r of uniqueOpenRows) {
    if (r.followUpStep === null) continue;
    uniqueOpenCounts.set(r.followUpStep, (uniqueOpenCounts.get(r.followUpStep) ?? 0) + 1);
  }

  const jobCount = (step: number, status: string) =>
    jobs.find((j) => j.stepNumber === step && j.status === status)?._count._all ?? 0;

  return steps.map((s) => ({
    stepNumber: s.stepNumber,
    sent: jobCount(s.stepNumber, "sent"),
    pending: jobCount(s.stepNumber, "pending") + jobCount(s.stepNumber, "sending"),
    failed: jobCount(s.stepNumber, "failed"),
    cancelled: jobCount(s.stepNumber, "cancelled") + jobCount(s.stepNumber, "skipped"),
    opens: openCounts.get(s.stepNumber) ?? 0,
    uniqueOpens: uniqueOpenCounts.get(s.stepNumber) ?? 0,
    clicks: clickCounts.get(s.stepNumber) ?? 0,
    replies: replyCounts.get(s.stepNumber) ?? 0,
    bounces: bounceCounts.get(s.stepNumber) ?? 0,
  }));
}
