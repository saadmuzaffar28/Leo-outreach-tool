import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { getSession, isOwner } from "@/lib/auth";
import { campaignUpdateSchema } from "@/lib/validation";
import { assertSameOrigin, badRequest, forbidden, jsonResponse, notFound } from "@/lib/http";
import type { RecipientStatus } from "@/lib/campaigns";
import { normalizeFollowUpSteps, validateFollowUpSteps } from "@/lib/followups/plan";
import { createFirstFollowUpJob, replaceFollowUpSteps } from "@/lib/followups/service";

const STATUS_KEYS: RecipientStatus[] = ["pending", "sending", "sent", "failed", "skipped"];

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const session = await getSession();
  if (!session) return forbidden();

  const campaign = await prisma.campaign.findUnique({
    where: { id: params.id },
    include: {
      template: true,
      googleAccount: true,
      microsoftAccount: true,
      smtpAccount: true,
      sendingAccounts: { include: { smtpAccount: true }, orderBy: { position: "asc" } },
      followUpSteps: { orderBy: { stepNumber: "asc" } },
    },
  });
  if (!campaign || !isOwner(session, campaign.userId)) return notFound("Campaign not found");

  const [counts, suppressedTotal] = await Promise.all([
    prisma.campaignRecipient.groupBy({
      by: ["status"],
      where: { campaignId: campaign.id },
      _count: { _all: true },
    }),
    prisma.suppression.count({ where: { userId: session.sub } }),
  ]);

  const stats = STATUS_KEYS.reduce<Record<string, number>>((acc, k) => {
    acc[k] = counts.find((r) => r.status === k)?._count._all ?? 0;
    return acc;
  }, {});

  const recipients = await prisma.campaignRecipient.findMany({
    where: { campaignId: campaign.id },
    orderBy: { createdAt: "asc" },
    include: { lead: true, smtpAccount: { select: { email: true } } },
  });

  return jsonResponse({
    campaign,
    stats,
    suppressedTotal,
    recipients: recipients.map((r) => ({
      id: r.id,
      status: r.status,
      recipient: r.recipient,
      firstName: r.lead?.firstName ?? null,
      practiceName: r.lead?.practiceName ?? null,
      subject: r.subject,
      attempts: r.attempts,
      lastError: r.lastError,
      nextAttemptAt: r.nextAttemptAt,
      sentAt: r.sentAt,
      // The frozen sending mailbox this recipient was assigned at campaign start.
      smtpAccountId: r.smtpAccountId,
      smtpMailboxEmail: r.smtpAccount?.email ?? null,
    })),
  });
}

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  const campaign = await prisma.campaign.findUnique({ where: { id: params.id } });
  if (!campaign || !isOwner(session, campaign.userId)) return notFound("Campaign not found");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const parsed = campaignUpdateSchema.safeParse(body);
  if (!parsed.success) return badRequest(parsed.error.issues[0]?.message ?? "Invalid update");

  // Sending mailboxes and the follow-up sequence are frozen once a campaign
  // has started. The template, tracking and the verification gate are read by
  // the worker on every tick, so they stay editable while a campaign runs: a
  // new template applies to recipients not yet sent (sent ones keep their
  // recorded subject). The check runs before any write so a mixed request is
  // rejected as a whole.
  const editableWhileRunning = campaign.status === "draft" || campaign.status === "stopped";
  if (!editableWhileRunning && parsed.data.smtpAccountIds !== undefined) {
    return badRequest("Sending mailboxes can only be changed before a campaign starts");
  }
  // A running campaign may gain a follow-up sequence, but its steps can only
  // be (re)defined while no follow-up has been scheduled yet: jobs reference
  // their step rows.
  if (!editableWhileRunning && parsed.data.followUps !== undefined) {
    const jobs = await prisma.followUpJob.count({ where: { campaignId: campaign.id } });
    if (jobs > 0) {
      return badRequest("Follow-up steps can't be changed once follow-ups have been scheduled");
    }
  }

  // Verification gate change — allowed whenever (the worker reads the policy
  // per tick, so tightening/loosening applies to the next send loop).
  if (parsed.data.verificationPolicy !== undefined) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { verificationPolicy: parsed.data.verificationPolicy },
    });
  }

  // Opener automation settings — read every tick, editable any time.
  if (
    parsed.data.autoAddOpenersAfterHours !== undefined ||
    parsed.data.autoAddOpenersMinOpens !== undefined ||
    parsed.data.isOpenerCampaign !== undefined
  ) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        ...(parsed.data.autoAddOpenersAfterHours !== undefined
          ? { autoAddOpenersAfterHours: parsed.data.autoAddOpenersAfterHours, isOpenerCampaign: true }
          : {}),
        ...(parsed.data.autoAddOpenersMinOpens !== undefined ? { autoAddOpenersMinOpens: parsed.data.autoAddOpenersMinOpens } : {}),
        ...(parsed.data.isOpenerCampaign !== undefined ? { isOpenerCampaign: parsed.data.isOpenerCampaign } : {}),
      },
    });
  }

  // Send priority — read by the worker every tick, so editable any time.
  if (parsed.data.priority !== undefined) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { priority: parsed.data.priority },
    });
  }

  if (parsed.data.trackingEnabled !== undefined) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { trackingEnabled: parsed.data.trackingEnabled },
    });
  }

  if (parsed.data.linkTrackingEnabled !== undefined) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { linkTrackingEnabled: parsed.data.linkTrackingEnabled },
    });
  }

  // Follow-up sequence configuration (draft/stopped only, enforced above).
  // Editing the configuration never rewrites emails already sent: the worker
  // snapshots a step's content onto the job at send time, so only unsent steps
  // are affected.
  if (parsed.data.followUps !== undefined) {
    const steps = normalizeFollowUpSteps(parsed.data.followUps);
    const check = validateFollowUpSteps(steps);
    if (!check.ok) return badRequest(check.errors.join("; "));
    const stepTemplateIds = Array.from(
      new Set(steps.map((s) => s.templateId).filter((v): v is string => Boolean(v))),
    );
    if (stepTemplateIds.length > 0) {
      const owned = await prisma.emailTemplate.findMany({
        where: { id: { in: stepTemplateIds }, userId: session.sub },
        select: { id: true },
      });
      if (owned.length !== stepTemplateIds.length) {
        return badRequest("One or more follow-up templates were not found");
      }
    }
    await replaceFollowUpSteps(campaign.id, steps);
  }

  if (parsed.data.followUpEnabled !== undefined) {
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { followUpEnabled: parsed.data.followUpEnabled },
    });
    // Turned on mid-campaign: recipients already emailed get step 1 too,
    // timed from their own send (a past-due one goes out on the next tick).
    if (parsed.data.followUpEnabled && !editableWhileRunning) {
      const sent = await prisma.campaignRecipient.findMany({
        where: { campaignId: campaign.id, status: "sent", isTest: false, sentAt: { not: null } },
        select: { id: true, sentAt: true },
      });
      for (const r of sent) {
        await createFirstFollowUpJob({ campaignId: campaign.id, recipientId: r.id, sentAt: r.sentAt! });
      }
    }
  }

  // Template change (legacy behaviour, unchanged).
  if (parsed.data.templateId !== undefined) {
    const template = await prisma.emailTemplate.findUnique({ where: { id: parsed.data.templateId } });
    if (!template || !isOwner(session, template.userId)) return notFound("Template not found");
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        templateId: template.id,
        templateSnapshot: Prisma.DbNull,
      },
    });
  }

  // Sending-mailbox selection change (draft/stopped only). Recipients do not
  // exist yet for drafts; for a stopped campaign, rows that were already sent
  // or attempted keep their frozen mailbox assignment and are never rewritten
  // here — only the selection used by the NEXT start is replaced.
  if (parsed.data.smtpAccountIds !== undefined) {
    const selectedSmtpIds = Array.from(new Set(parsed.data.smtpAccountIds));

    const smtpAccounts = await prisma.smtpAccount.findMany({
      where: { id: { in: selectedSmtpIds } },
    });
    const smtpById = new Map(smtpAccounts.map((a) => [a.id, a]));
    const orderedSmtp = selectedSmtpIds
      .map((id) => smtpById.get(id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    if (orderedSmtp.length !== selectedSmtpIds.length || orderedSmtp.some((a) => a.userId !== session.sub)) {
      return notFound("Sending account not found");
    }
    const disconnected = orderedSmtp.find((a) => a.status !== "connected");
    if (disconnected) {
      return badRequest(`Mailbox "${disconnected.email}" is not connected. Reconnect it in Settings first.`);
    }

    await prisma.$transaction([
      prisma.campaignSendingAccount.deleteMany({ where: { campaignId: campaign.id } }),
      prisma.campaignSendingAccount.createMany({
        data: orderedSmtp.map((a, i) => ({ campaignId: campaign.id, smtpAccountId: a.id, position: i })),
      }),
      prisma.campaign.update({
        where: { id: campaign.id },
        data: {
          smtpAccountId: orderedSmtp[0].id,
          googleAccountId: null,
          microsoftAccountId: null,
        },
      }),
    ]);
  }

  const updated = await prisma.campaign.findUnique({ where: { id: campaign.id } });
  return jsonResponse({ campaign: updated });
}

export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  const session = await getSession();
  if (!session) return forbidden();
  const campaign = await prisma.campaign.findUnique({ where: { id: params.id } });
  if (!campaign || !isOwner(session, campaign.userId)) return notFound("Campaign not found");

  if (campaign.status === "active") {
    return jsonResponse({ error: "Stop the campaign before deleting it" }, 409);
  }
  await prisma.campaign.delete({ where: { id: campaign.id } });
  return jsonResponse({ ok: true });
}