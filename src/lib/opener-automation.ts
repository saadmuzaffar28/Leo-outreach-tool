import { prisma } from "@/lib/prisma";
import { generateTrackingId } from "@/lib/analytics/tracking";

/**
 * Opener automation.
 *
 * A campaign with `autoAddOpenersAfterHours` set collects engaged readers from
 * the user's OTHER campaigns: anyone with at least `autoAddOpenersMinOpens`
 * real opens (automated opens excluded) whose first open was at least that
 * many hours ago is added as a recipient — sent from the same mailbox that
 * emailed them before — unless they:
 *   - replied (a genuine reply, any campaign),
 *   - are on the suppression list,
 *   - are already a recipient of ANY opener campaign (no repeats).
 * Opens of opener-campaign emails never count. A draft automation campaign is
 * switched to active when its first recipients are added.
 */

const LOOKBACK_DAYS = 30;
const MAX_ADDED_PER_TICK = 100;

export async function runOpenerAutomation(now: Date = new Date()): Promise<number> {
  const autos = await prisma.campaign.findMany({
    where: { autoAddOpenersAfterHours: { not: null }, status: { in: ["draft", "active"] } },
    select: {
      id: true,
      userId: true,
      status: true,
      autoAddOpenersAfterHours: true,
      autoAddOpenersMinOpens: true,
      trackingEnabled: true,
      linkTrackingEnabled: true,
    },
  });
  let total = 0;
  for (const c of autos) {
    total += await addOpenersTo(c, now);
  }
  return total;
}

async function addOpenersTo(
  c: {
    id: string;
    userId: string;
    status: string;
    autoAddOpenersAfterHours: number | null;
    autoAddOpenersMinOpens: number;
    trackingEnabled: boolean;
    linkTrackingEnabled: boolean;
  },
  now: Date,
): Promise<number> {
  const hours = c.autoAddOpenersAfterHours ?? 24;
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  const lookback = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);

  const openerCampaigns = await prisma.campaign.findMany({
    where: { userId: c.userId, isOpenerCampaign: true },
    select: { id: true },
  });
  const openerIds = openerCampaigns.map((x) => x.id);

  const grouped = await prisma.emailOpenEvent.groupBy({
    by: ["recipientId"],
    where: {
      userId: c.userId,
      kind: { not: "automated" },
      createdAt: { gte: lookback },
      campaignId: { notIn: [...openerIds, c.id] },
    },
    _count: { _all: true },
    _min: { createdAt: true },
  });
  const eligible = grouped.filter(
    (g) => g._count._all >= Math.max(1, c.autoAddOpenersMinOpens) && g._min.createdAt! <= cutoff,
  );
  if (eligible.length === 0) return 0;

  const ids = eligible.map((g) => g.recipientId);
  const [recipients, replied, suppressions, already] = await Promise.all([
    prisma.campaignRecipient.findMany({
      where: { id: { in: ids }, isTest: false },
      select: { id: true, recipient: true, leadId: true, smtpAccountId: true, sentAt: true },
    }),
    prisma.emailReplyEvent.findMany({
      where: { userId: c.userId, kind: "reply" },
      select: { sender: true, recipientId: true },
    }),
    prisma.suppression.findMany({ where: { userId: c.userId }, select: { email: true } }),
    prisma.campaignRecipient.findMany({
      where: { campaignId: { in: [...openerIds, c.id] } },
      select: { recipient: true },
    }),
  ]);

  const repliedIds = new Set(replied.map((r) => r.recipientId).filter(Boolean) as string[]);
  const repliedEmails = new Set(replied.map((r) => r.sender.toLowerCase()));
  const blocked = new Set([
    ...suppressions.map((s) => s.email.toLowerCase()),
    ...already.map((a) => a.recipient.toLowerCase()),
  ]);

  const toAdd: { recipient: string; leadId: string | null; smtpAccountId: string | null }[] = [];
  const seen = new Set<string>();
  for (const r of recipients) {
    const email = r.recipient.toLowerCase();
    if (!r.sentAt || seen.has(email) || blocked.has(email)) continue;
    if (repliedIds.has(r.id) || repliedEmails.has(email)) continue;
    seen.add(email);
    toAdd.push({ recipient: r.recipient, leadId: r.leadId, smtpAccountId: r.smtpAccountId });
    if (toAdd.length >= MAX_ADDED_PER_TICK) break;
  }
  if (toAdd.length === 0) return 0;

  const res = await prisma.campaignRecipient.createMany({
    data: toAdd.map((t) => ({
      campaignId: c.id,
      recipient: t.recipient,
      leadId: t.leadId,
      smtpAccountId: t.smtpAccountId,
      status: "pending",
      trackingId: c.trackingEnabled || c.linkTrackingEnabled ? generateTrackingId() : null,
    })),
    skipDuplicates: true,
  });
  if (res.count > 0 && c.status === "draft") {
    await prisma.campaign.update({
      where: { id: c.id },
      data: { status: "active", startedAt: now, isOpenerCampaign: true },
    });
  }
  return res.count;
}
