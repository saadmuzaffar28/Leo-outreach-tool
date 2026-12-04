import { prisma } from "@/lib/prisma";

/**
 * Recipients who opened a campaign email, from EmailOpenEvent rows.
 *
 * Opens classified "automated" (security scanners, link checkers, image
 * pre-fetch) are left out. Apple Mail Privacy Protection still shows up as an
 * open for some recipients, so an open is a signal of interest, not proof.
 */

export interface OpenedRow {
  recipientId: string;
  email: string;
  name: string;
  practice: string | null;
  leadId: string | null;
  campaignId: string;
  campaignName: string;
  opens: number;
  firstOpenedAt: string;
  lastOpenedAt: string;
  sentAt: string | null;
  replied: boolean;
  followUpsSent: number;
}

export async function listOpened(
  userId: string,
  opts: { days?: number; campaignId?: string; noReplyOnly?: boolean; minOpens?: number } = {},
): Promise<OpenedRow[]> {
  const since = new Date(Date.now() - Math.min(Math.max(opts.days ?? 30, 1), 180) * 86_400_000);
  const grouped = await prisma.emailOpenEvent.groupBy({
    by: ["recipientId"],
    where: {
      userId,
      createdAt: { gte: since },
      kind: { not: "automated" },
      ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    },
    _count: { _all: true },
    _min: { createdAt: true },
    _max: { createdAt: true },
  });
  const minOpens = Math.max(opts.minOpens ?? 1, 1);
  const hits = grouped.filter((g) => g._count._all >= minOpens);
  if (hits.length === 0) return [];

  const ids = hits.map((g) => g.recipientId);
  const [recipients, replies, followUps] = await Promise.all([
    prisma.campaignRecipient.findMany({
      where: { id: { in: ids }, campaign: { userId } },
      select: {
        id: true,
        recipient: true,
        sentAt: true,
        leadId: true,
        campaign: { select: { id: true, name: true } },
        lead: { select: { firstName: true, lastName: true, practiceName: true } },
      },
    }),
    prisma.emailReplyEvent.findMany({
      where: { userId, recipientId: { in: ids }, kind: "reply" },
      select: { recipientId: true },
    }),
    prisma.followUpJob.groupBy({
      by: ["recipientId"],
      where: { recipientId: { in: ids }, status: "sent" },
      _count: { _all: true },
    }),
  ]);
  const replied = new Set(replies.map((r) => r.recipientId));
  const fuCount = new Map(followUps.map((f) => [f.recipientId, f._count._all]));
  const byId = new Map(recipients.map((r) => [r.id, r]));

  const rows: OpenedRow[] = [];
  for (const g of hits) {
    const r = byId.get(g.recipientId);
    if (!r) continue;
    const didReply = replied.has(r.id);
    if (opts.noReplyOnly && didReply) continue;
    const first = r.lead?.firstName && r.lead.firstName !== "there" ? r.lead.firstName : "";
    rows.push({
      recipientId: r.id,
      email: r.recipient,
      name: [first, r.lead?.lastName].filter(Boolean).join(" "),
      practice: r.lead?.practiceName ?? null,
      leadId: r.leadId,
      campaignId: r.campaign.id,
      campaignName: r.campaign.name,
      opens: g._count._all,
      firstOpenedAt: g._min.createdAt!.toISOString(),
      lastOpenedAt: g._max.createdAt!.toISOString(),
      sentAt: r.sentAt?.toISOString() ?? null,
      replied: didReply,
      followUpsSent: fuCount.get(r.id) ?? 0,
    });
  }
  rows.sort((a, b) => b.opens - a.opens || b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  return rows;
}
