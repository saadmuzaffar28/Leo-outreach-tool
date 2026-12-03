/**
 * Campaign analytics aggregation — Overview / Opens / Replies / Bounces /
 * Sending failures, all scoped to the owning user.
 *
 * HONESTY RULES ENFORCED HERE:
 *  - "Opens" are recorded pixel requests. Unique opens = distinct recipients
 *    with >= 1 event; total opens = the deduped event count. "No opens" is
 *    rendered as "No recorded opens" — it never means unread.
 *  - "Replies" are only messages the poller attributed via our Message-ID
 *    token. Unmatched reply-shaped messages are counted separately and marked
 *    for review, never merged into the matched number.
 *  - "Bounces" are only SMTP envelope rejections recorded by the send worker.
 *    Gmail/Microsoft bounces are unavailable (no inbound feed with current
 *    scopes) and the UI says so.
 *  - Denominators are always the snapshot-total recipients (`Recipients`
 *    card), so percentages are honest even when tracking was off historically.
 */

import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";

export interface CampaignAnalytics {
  trackingEnabled: boolean;
  // --- recipients (snapshot rows) ---
  recipientTotal: number;
  sent: number;
  failed: number;
  skipped: number;
  remaining: number;
  // --- opens ---
  openEvents: number;
  uniqueOpeners: number;
  humanOpens: number;
  automatedOpens: number;
  automatedOpeners: number;
  // --- link clicks ---
  clickEvents: number;
  uniqueClickers: number;
  humanClicks: number;
  automatedClicks: number;
  topLinks: CampaignTopLink[];
  // --- replies ---
  matchedReplies: number;
  unmatchedReplies: number;
  // --- bounces ---
  hardBounces: number;
  softBounces: number;
  otherBounces: number;
  bouncedRecipients: number;
  // --- capability flags ---
  openTrackingOn: boolean; // master switch AND per-campaign opt-in
  linkTrackingOn: boolean; // master switch AND per-campaign opt-in
  replySyncOn: boolean; // master switch only
  legacySmtp: boolean; // smtp-only campaign (no gmail/microsoft/IMAP reply path)
}

export interface CampaignTopLink {
  destination: string;
  clicks: number;
  uniqueClickers: number;
}

export async function getCampaignAnalytics(
  campaignId: string,
  userId: string,
  opts?: { since?: Date },
): Promise<CampaignAnalytics> {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: {
      userId: true,
      trackingEnabled: true,
      linkTrackingEnabled: true,
      googleAccountId: true,
      microsoftAccountId: true,
      smtpAccountId: true,
    },
  });
  if (!campaign || campaign.userId !== userId) {
    throw new Error("not_found");
  }
  const since = opts?.since;

  const [recipientCounts, openAgg, matchedReplyCount, unmatchedReplyCount, bounceAgg, clickAgg, clickRows] =
    await Promise.all([
      prisma.campaignRecipient.groupBy({
        by: ["status"],
        where: { campaignId },
        _count: { _all: true },
      }),
      prisma.emailOpenEvent.groupBy({
        by: ["kind"],
        where: {
          campaignId,
          ...(since ? { createdAt: { gte: since } } : {}),
        },
        _count: { _all: true },
      }),
      prisma.emailReplyEvent.count({
        where: { campaignId, matched: true, ...(since ? { createdAt: { gte: since } } : {}) },
      }),
      // Unmatched replies are campaign-independent (no attribution possible),
      // so they are counted per user as an inbox-wide "for review" bucket.
      prisma.emailReplyEvent.count({
        where: { userId, matched: false, kind: "reply", ...(since ? { createdAt: { gte: since } } : {}) },
      }),
      prisma.bounceEvent.groupBy({
        by: ["kind"],
        where: {
          campaignId,
          ...(since ? { at: { gte: since } } : {}),
        },
        _count: { _all: true },
      }),
      prisma.emailClickEvent.groupBy({
        by: ["kind"],
        where: {
          campaignId,
          ...(since ? { createdAt: { gte: since } } : {}),
        },
        _count: { _all: true },
      }),
      // One row per (destination, recipient) so both total and unique clicks
      // per link can be derived without a second round-trip.
      prisma.emailClickEvent.groupBy({
        by: ["destination", "recipientId"],
        where: {
          campaignId,
          ...(since ? { createdAt: { gte: since } } : {}),
        },
        _count: { _all: true },
      }),
    ]);

  const total = recipientCounts.reduce((n, r) => n + r._count._all, 0);
  const countOf = (status: string) =>
    recipientCounts.find((r) => r.status === status)?._count._all ?? 0;

  const openOf = (kind: string) =>
    openAgg.find((r) => r.kind === kind)?._count._all ?? 0;
  const automatedOpens = openOf("automated");
  const humanOpens = openOf("human") + openOf("unknown");
  const openEvents = openAgg.reduce((n, r) => n + r._count._all, 0);

  const uniqueOpeners = await prisma.emailOpenEvent.groupBy({
    by: ["recipientId"],
    where: { campaignId, ...(since ? { createdAt: { gte: since } } : {}) },
    _count: { _all: true },
  }).then((rows) => rows.length);

  const automatedOpeners = await prisma.emailOpenEvent.groupBy({
    by: ["recipientId"],
    where: { campaignId, kind: "automated", ...(since ? { createdAt: { gte: since } } : {}) },
    _count: { _all: true },
  }).then((rows) => rows.length);

  const matchedReplies = matchedReplyCount;
  const unmatchedReplies = unmatchedReplyCount;

  const clickOf = (kind: string) =>
    clickAgg.find((r) => r.kind === kind)?._count._all ?? 0;
  const automatedClicks = clickOf("automated");
  const humanClicks = clickOf("human") + clickOf("unknown");
  const clickEvents = clickAgg.reduce((n, r) => n + r._count._all, 0);
  const clickers = new Set<string>();
  const byDestination = new Map<string, { clicks: number; recipients: Set<string> }>();
  for (const row of clickRows) {
    clickers.add(row.recipientId);
    const entry = byDestination.get(row.destination) ?? { clicks: 0, recipients: new Set<string>() };
    entry.clicks += row._count._all;
    entry.recipients.add(row.recipientId);
    byDestination.set(row.destination, entry);
  }
  const topLinks: CampaignTopLink[] = Array.from(byDestination.entries())
    .map(([destination, v]) => ({ destination, clicks: v.clicks, uniqueClickers: v.recipients.size }))
    .sort((a, b) => b.clicks - a.clicks || b.uniqueClickers - a.uniqueClickers)
    .slice(0, 20);

  const bounceOf = (kind: string) =>
    bounceAgg.find((r) => r.kind === kind)?._count._all ?? 0;
  const bouncedRecipients = await prisma.bounceEvent.groupBy({
    by: ["recipientId"],
    where: { campaignId, ...(since ? { at: { gte: since } } : {}) },
    _count: { _all: true },
  }).then((rows) => rows.length);

  return {
    trackingEnabled: campaign.trackingEnabled,
    recipientTotal: total,
    sent: countOf("sent"),
    failed: countOf("failed"),
    skipped: countOf("skipped"),
    remaining: countOf("pending") + countOf("sending"),
    openEvents,
    uniqueOpeners,
    humanOpens,
    automatedOpens,
    automatedOpeners,
    clickEvents,
    uniqueClickers: clickers.size,
    humanClicks,
    automatedClicks,
    topLinks,
    matchedReplies,
    unmatchedReplies,
    hardBounces: bounceOf("hard"),
    softBounces: bounceOf("soft"),
    otherBounces: bounceOf("other"),
    bouncedRecipients,
    openTrackingOn: env.OPEN_TRACKING_ENABLED && campaign.trackingEnabled,
    linkTrackingOn: env.LINK_TRACKING_ENABLED && campaign.linkTrackingEnabled,
    replySyncOn: env.REPLY_SYNC_ENABLED,
    legacySmtp: !campaign.googleAccountId && !campaign.microsoftAccountId && Boolean(campaign.smtpAccountId),
  };
}

/**
 * Per-mailbox performance for ONE campaign: how each sending mailbox assigned
 * to this campaign performed (accepted/failed/bounced/opened/replied). This is
 * the "Mailbox performance" tab on the campaign page — it is campaign-scoped,
 * unlike the global Mailbox Health dashboard.
 *
 * Ownership is enforced by loading the campaign filtered on userId first.
 */
export interface CampaignMailboxPerformance {
  mailboxId: string;
  label: string;
  kind: "smtp" | "gmail" | "microsoft";
  recipients: number;
  sent: number;
  failed: number;
  bounces: number;
  uniqueOpens: number;
  matchedReplies: number;
}

export async function getCampaignMailboxPerformance(
  campaignId: string,
  userId: string,
  opts?: { since?: Date },
): Promise<CampaignMailboxPerformance[]> {
  const since = opts?.since;
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: {
      userId: true,
      googleAccountId: true,
      microsoftAccountId: true,
      smtpAccountId: true,
      googleAccount: { select: { googleEmail: true } },
      microsoftAccount: { select: { microsoftEmail: true } },
      smtpAccount: { select: { email: true } },
    },
  });
  if (!campaign || campaign.userId !== userId) throw new Error("not_found");

  const [recipientGroups, openGroups, bounceGroups, replyGroups] = await Promise.all([
    prisma.campaignRecipient.groupBy({
      by: ["smtpAccountId", "status"],
      where: { campaignId },
      _count: { _all: true },
    }),
    prisma.emailOpenEvent.groupBy({
      by: ["mailboxId", "recipientId"],
      where: { campaignId, ...(since ? { createdAt: { gte: since } } : {}) },
      _count: { _all: true },
    }),
    prisma.bounceEvent.groupBy({
      by: ["mailboxId"],
      where: { campaignId, ...(since ? { at: { gte: since } } : {}) },
      _count: { _all: true },
    }),
    prisma.emailReplyEvent.groupBy({
      by: ["providerAccountId"],
      where: { campaignId, matched: true, ...(since ? { createdAt: { gte: since } } : {}) },
      _count: { _all: true },
    }),
  ]);

  const smtpIds = Array.from(
    new Set(recipientGroups.map((r) => r.smtpAccountId).filter((v): v is string => Boolean(v))),
  );
  const smtpEmails = smtpIds.length
    ? await prisma.smtpAccount.findMany({ where: { id: { in: smtpIds }, userId }, select: { id: true, email: true } })
    : [];
  const emailById = new Map(smtpEmails.map((s) => [s.id, s.email] as const));

  // Bucket key: per-recipient SMTP mailbox, else the campaign's single
  // Gmail/Outlook account, else the legacy campaign SMTP account.
  const fallback: { id: string; label: string; kind: "gmail" | "microsoft" | "smtp" } | null = campaign.googleAccountId
    ? { id: campaign.googleAccountId, label: campaign.googleAccount?.googleEmail ?? "Gmail account", kind: "gmail" }
    : campaign.microsoftAccountId
      ? { id: campaign.microsoftAccountId, label: campaign.microsoftAccount?.microsoftEmail ?? "Outlook account", kind: "microsoft" }
      : campaign.smtpAccountId
        ? { id: campaign.smtpAccountId, label: campaign.smtpAccount?.email ?? "SMTP account", kind: "smtp" }
        : null;

  const kindOf = (id: string): "smtp" | "gmail" | "microsoft" =>
    campaign.googleAccountId === id ? "gmail" : campaign.microsoftAccountId === id ? "microsoft" : "smtp";
  const labelOf = (id: string) => emailById.get(id) ?? fallback?.label ?? "Sending mailbox";

  const map = new Map<string, CampaignMailboxPerformance>();
  const bucket = (id: string, label: string, kind: "smtp" | "gmail" | "microsoft") => {
    const existing = map.get(id);
    if (existing) return existing;
    const created: CampaignMailboxPerformance = {
      mailboxId: id, label, kind, recipients: 0, sent: 0, failed: 0, bounces: 0, uniqueOpens: 0, matchedReplies: 0,
    };
    map.set(id, created);
    return created;
  };

  for (const g of recipientGroups) {
    const id = g.smtpAccountId ?? fallback?.id;
    if (!id) continue;
    const b = bucket(id, labelOf(id), kindOf(id));
    b.recipients += g._count._all;
    if (g.status === "sent") b.sent += g._count._all;
    if (g.status === "failed") b.failed += g._count._all;
  }

  // unique opens = distinct recipients with >=1 open, per mailbox
  const seenOpen = new Map<string, Set<string>>();
  for (const g of openGroups) {
    const id = g.mailboxId ?? fallback?.id;
    if (!id) continue;
    const b = bucket(id, labelOf(id), kindOf(id));
    const set = seenOpen.get(id) ?? new Set<string>();
    set.add(g.recipientId);
    seenOpen.set(id, set);
    b.uniqueOpens = set.size;
  }

  for (const g of bounceGroups) {
    const id = g.mailboxId ?? fallback?.id;
    if (!id) continue;
    bucket(id, labelOf(id), kindOf(id)).bounces += g._count._all;
  }

  for (const g of replyGroups) {
    const id = g.providerAccountId;
    bucket(id, labelOf(id), kindOf(id)).matchedReplies += g._count._all;
  }

  return Array.from(map.values()).sort((a, b) => b.recipients - a.recipients);
}