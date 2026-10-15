/**
 * Campaign follow-up sequence API.
 *
 *   GET  /api/campaigns/[id]/followups?filter=active
 *        → overview totals, per-step stats, recipient-level rows, upcoming sends
 *   POST /api/campaigns/[id]/followups
 *        → { action: "pause" | "resume" | "cancel_all" | "cancel_recipient"
 *                    | "resume_recipient", recipientId? }
 *
 * Reads report real database values only. Controls are idempotent and never
 * touch emails that were already sent.
 */

import { prisma } from "@/lib/prisma";
import { getSession, isOwner } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse, notFound } from "@/lib/http";
import {
  cancelRemainingFollowUps,
  getFollowUpAnalytics,
  getFollowUpOverview,
  getFollowUpRecipientRows,
  getFollowUpStepStats,
  resumeRecipientFollowUps,
  setSequencePaused,
  stopRecipientFollowUps,
  type FollowUpRowFilter,
} from "@/lib/followups/service";
import { cumulativeDayOffsets, FOLLOWUP_MAX_STEPS } from "@/lib/followups/plan";

const FILTERS: FollowUpRowFilter[] = [
  "all",
  "active",
  "completed",
  "replied",
  "cancelled",
  "failed",
  "pending",
];

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const session = await getSession();
  if (!session) return forbidden();

  const campaign = await prisma.campaign.findUnique({
    where: { id: params.id },
    select: {
      id: true,
      userId: true,
      name: true,
      status: true,
      followUpEnabled: true,
      followUpPaused: true,
      followUpSteps: {
        orderBy: { stepNumber: "asc" },
        include: { template: { select: { id: true, name: true, subject: true } } },
      },
    },
  });
  if (!campaign || !isOwner(session, campaign.userId)) return notFound("Campaign not found");

  const rawFilter = new URL(req.url).searchParams.get("filter") ?? "all";
  const filter = (FILTERS as string[]).includes(rawFilter)
    ? (rawFilter as FollowUpRowFilter)
    : "all";

  const [overview, rows, stepStats, upcoming, analytics] = await Promise.all([
    getFollowUpOverview(campaign.id),
    getFollowUpRecipientRows(campaign.id, filter),
    getFollowUpStepStats(campaign.id),
    prisma.followUpJob.findMany({
      where: { campaignId: campaign.id, status: "pending", scheduledFor: { gte: new Date() } },
      orderBy: { scheduledFor: "asc" },
      take: 25,
      select: {
        id: true,
        stepNumber: true,
        scheduledFor: true,
        recipient: { select: { recipient: true } },
      },
    }),
    getFollowUpAnalytics(campaign.id),
  ]);

  const dayOffsets = cumulativeDayOffsets(campaign.followUpSteps);
  const steps = campaign.followUpSteps.map((s, i) => ({
    id: s.id,
    stepNumber: s.stepNumber,
    delayDays: s.delayDays,
    scheduledDay: dayOffsets[i] ?? null,
    templateId: s.templateId,
    templateName: s.template?.name ?? null,
    templateSubject: s.template?.subject ?? null,
  }));

  return jsonResponse({
    campaign: {
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      followUpEnabled: campaign.followUpEnabled,
      followUpPaused: campaign.followUpPaused,
    },
    maxSteps: FOLLOWUP_MAX_STEPS,
    steps,
    overview,
    stepStats,
    analytics,
    recipients: rows,
    upcoming: upcoming.map((u) => ({
      id: u.id,
      stepNumber: u.stepNumber,
      scheduledFor: u.scheduledFor,
      recipient: u.recipient?.recipient ?? null,
    })),
  });
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();

  const campaign = await prisma.campaign.findUnique({
    where: { id: params.id },
    select: { id: true, userId: true },
  });
  if (!campaign || !isOwner(session, campaign.userId)) return notFound("Campaign not found");

  let body: { action?: string; recipientId?: string };
  try {
    body = (await req.json()) as { action?: string; recipientId?: string };
  } catch {
    return badRequest("Invalid JSON body");
  }
  const action = body.action;

  switch (action) {
    case "pause": {
      await setSequencePaused(campaign.id, true);
      return jsonResponse({ ok: true, followUpPaused: true });
    }
    case "resume": {
      await setSequencePaused(campaign.id, false);
      return jsonResponse({ ok: true, followUpPaused: false });
    }
    case "cancel_all": {
      const count = await cancelRemainingFollowUps({ campaignId: campaign.id, reason: "manual" });
      return jsonResponse({ ok: true, cancelled: count });
    }
    case "cancel_recipient": {
      if (!body.recipientId) return badRequest("recipientId is required");
      const recipient = await prisma.campaignRecipient.findUnique({
        where: { id: body.recipientId },
        select: { id: true, campaignId: true },
      });
      if (!recipient || recipient.campaignId !== campaign.id) {
        return notFound("Recipient not found on this campaign");
      }
      const count = await stopRecipientFollowUps(recipient.id, "manual");
      return jsonResponse({ ok: true, cancelled: count });
    }
    case "resume_recipient": {
      if (!body.recipientId) return badRequest("recipientId is required");
      const recipient = await prisma.campaignRecipient.findUnique({
        where: { id: body.recipientId },
        select: { id: true, campaignId: true },
      });
      if (!recipient || recipient.campaignId !== campaign.id) {
        return notFound("Recipient not found on this campaign");
      }
      await resumeRecipientFollowUps(recipient.id);
      return jsonResponse({ ok: true });
    }
    default:
      return badRequest("Unsupported action");
  }
}
