import { prisma } from "@/lib/prisma";

/**
 * Bounce reporting and the per-mailbox bounce guard.
 *
 * A bounce is a BounceEvent: either the server refused the address while
 * sending ("smtp_rejected") or a bounce notice arrived later
 * ("bounce_notice"). Rates are hard bounces / campaign emails sent from that
 * mailbox in the window.
 */

/** Above this rate (with enough volume) a mailbox stops sending for now. */
export const BOUNCE_GUARD_RATE = 0.05;
export const BOUNCE_GUARD_MIN_SENT = 40;
export const BOUNCE_GUARD_DAYS = 3;
/**
 * The guard only judges sends made after valid-only sending was switched on.
 * Earlier sends went to unverified lists (15.8% bounced); holding every
 * mailbox over that backlog would stop sending without protecting anything.
 */
export const BOUNCE_GUARD_SINCE = new Date("2026-12-03T22:30:00Z");
/** Shown as a warning on the Bounces page. */
export const BOUNCE_WARN_RATE = 0.02;

export interface MailboxBounceStat {
  mailboxId: string;
  email: string;
  sent: number;
  bounced: number;
  rate: number;
  guarded: boolean;
}

export async function mailboxBounceStats(userId: string, days: number): Promise<MailboxBounceStat[]> {
  const since = new Date(Date.now() - days * 86_400_000);
  const accounts = await prisma.smtpAccount.findMany({ where: { userId }, select: { id: true, email: true }, orderBy: { email: "asc" } });
  const ids = accounts.map((a) => a.id);
  const [sent, bounced, guard] = await Promise.all([
    prisma.campaignRecipient.groupBy({
      by: ["smtpAccountId"],
      where: { smtpAccountId: { in: ids }, sentAt: { gte: since }, isTest: false },
      _count: { _all: true },
    }),
    prisma.bounceEvent.groupBy({
      by: ["mailboxId"],
      where: { userId, mailboxId: { in: ids }, kind: "hard", at: { gte: since } },
      _count: { _all: true },
    }),
    Promise.all(ids.map((id) => mailboxBounceRate(id))),
  ]);
  const sentBy = new Map(sent.map((s) => [s.smtpAccountId, s._count._all]));
  const bouncedBy = new Map(bounced.map((b) => [b.mailboxId, b._count._all]));
  return accounts.map((a, i) => {
    const s = sentBy.get(a.id) ?? 0;
    const b = bouncedBy.get(a.id) ?? 0;
    return { mailboxId: a.id, email: a.email, sent: s, bounced: b, rate: s > 0 ? b / s : 0, guarded: guard[i].guarded };
  });
}

/** The guard's view of one mailbox: its hard-bounce rate over the last few days. */
export async function mailboxBounceRate(mailboxId: string): Promise<{ sent: number; bounced: number; rate: number; guarded: boolean }> {
  const windowStart = new Date(Date.now() - BOUNCE_GUARD_DAYS * 86_400_000);
  const since = windowStart > BOUNCE_GUARD_SINCE ? windowStart : BOUNCE_GUARD_SINCE;
  // Bounces are matched to the sends in the window (a bounce notice for an
  // older send does not count against today's sending).
  const sentRows = await prisma.campaignRecipient.findMany({
    where: { smtpAccountId: mailboxId, sentAt: { gte: since }, isTest: false },
    select: { id: true },
  });
  const sent = sentRows.length;
  const bounced = sent
    ? await prisma.bounceEvent.count({
        where: { kind: "hard", recipientId: { in: sentRows.map((r) => r.id) } },
      })
    : 0;
  const rate = sent > 0 ? bounced / sent : 0;
  return { sent, bounced, rate, guarded: sent >= BOUNCE_GUARD_MIN_SENT && rate > BOUNCE_GUARD_RATE };
}

export interface BounceRow {
  id: string;
  at: string;
  email: string;
  name: string | null;
  campaignName: string | null;
  campaignId: string | null;
  mailbox: string | null;
  kind: string;
  code: string | null;
  source: string;
}

export async function listBounces(userId: string, days: number, take = 500): Promise<BounceRow[]> {
  const since = new Date(Date.now() - days * 86_400_000);
  const events = await prisma.bounceEvent.findMany({
    where: { userId, at: { gte: since } },
    orderBy: { at: "desc" },
    take,
  });
  const recIds = Array.from(new Set(events.map((e) => e.recipientId)));
  const mailIds = Array.from(new Set(events.map((e) => e.mailboxId).filter((v): v is string => Boolean(v))));
  const [recs, boxes] = await Promise.all([
    prisma.campaignRecipient.findMany({
      where: { id: { in: recIds } },
      select: {
        id: true,
        recipient: true,
        campaign: { select: { id: true, name: true } },
        lead: { select: { firstName: true, lastName: true } },
      },
    }),
    prisma.smtpAccount.findMany({ where: { id: { in: mailIds } }, select: { id: true, email: true } }),
  ]);
  const recBy = new Map(recs.map((r) => [r.id, r]));
  const boxBy = new Map(boxes.map((b) => [b.id, b.email]));
  return events.map((e) => {
    const r = recBy.get(e.recipientId);
    const first = r?.lead?.firstName && r.lead.firstName !== "there" ? r.lead.firstName : "";
    return {
      id: e.id,
      at: e.at.toISOString(),
      email: r?.recipient ?? "",
      name: [first, r?.lead?.lastName].filter(Boolean).join(" ") || null,
      campaignName: r?.campaign.name ?? null,
      campaignId: r?.campaign.id ?? null,
      mailbox: e.mailboxId ? boxBy.get(e.mailboxId) ?? null : null,
      kind: e.kind,
      code: e.code,
      source: e.source,
    };
  });
}
