/**
 * Mailbox health dashboard — per sending mailbox: connection, DNS auth,
 * attempt/bounce/open/reply telemetry and the transparent health score.
 *
 * SCOPING: every query is filtered to `userId` at the source (mailbox rows are
 * fetched per user; event queries carry the user's campaign/mailbox ids), so
 * one user can never see another user's telemetry.
 *
 * HONEST UNAVAILABILITY:
 *  - SMTP mailbox without IMAP -> reply sync "unavailable" (no IMAP config).
 *  - Legacy Gmail account without gmail.readonly -> reply sync "unavailable".
 *  - Microsoft -> reply sync and bounce feeds are unavailable (no Mail.Read /
 *    no inbound bounce feed with the app's current scopes). The score uses
 *    send/accept/open telemetry and DNS only, and the UI says so.
 */

import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";
import { checkDomainDns, type DnsCheck } from "@/lib/analytics/dns";
import { computeHealthScore, type HealthScore, type MailboxHealthSignals } from "@/lib/analytics/health";

export type MailboxKind = "gmail" | "microsoft" | "smtp";

export interface MailboxHealthRow {
  mailboxId: string;
  kind: MailboxKind;
  email: string;
  /** human label: connected / disconnected / token expired / unconfigured. */
  connection: string;
  domain: string;
  signals: MailboxHealthSignals;
  health: HealthScore;
  lastSend: Date | null;
  lastInboundSync: Date | null;
  syncState: string | null; // ok | error | unavailable | null (never synced)
  opens: { unique: number; total: number };
  replies: { matched: number; unmatched: number };
  replySyncNote: string | null;
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1) : email;
}

async function collectMailboxSignals(opts: {
  userId: string;
  mailboxId: string;
  since: Date;
  kind: MailboxKind;
  recipientWhere: Record<string, unknown>;
}): Promise<{
  signals: MailboxHealthSignals;
  lastSend: Date | null;
  opens: { unique: number; total: number };
  replies: { matched: number; unmatched: number };
  syncState: string | null;
  lastInboundSync: Date | null;
}> {
  const { userId, mailboxId, since, recipientWhere, kind } = opts;

  const [accepted, lastSentRow, failRows, openRows, bounceRows, replyRows, checkpoints] = await Promise.all([
    // Accepted sends in the window. This is the denominator the score uses (and
    // the gate for "Not enough data"), so it MUST be a real count — never a
    // single-row probe.
    prisma.campaignRecipient.count({
      where: { ...recipientWhere, sentAt: { gte: since } },
    }),
    prisma.campaignRecipient.findFirst({
      where: { ...recipientWhere, sentAt: { gte: since } },
      select: { sentAt: true },
      orderBy: { sentAt: "desc" },
    }),
    prisma.campaignRecipient.count({
      where: { ...recipientWhere, status: "failed", updatedAt: { gte: since } },
    }),
    prisma.emailOpenEvent.findMany({
      where: { userId, mailboxId, createdAt: { gte: since } },
      select: { recipientId: true },
    }),
    prisma.bounceEvent.groupBy({
      by: ["kind"],
      where: { userId, mailboxId, at: { gte: since } },
      _count: { _all: true },
    }),
    prisma.emailReplyEvent.groupBy({
      by: ["matched"],
      where: { userId, providerAccountId: mailboxId, kind: "reply", createdAt: { gte: since } },
      _count: { _all: true },
    }),
    prisma.mailboxSyncCheckpoint.findUnique({
      where: { provider_providerAccountId: { provider: kind === "gmail" ? "gmail" : "imap", providerAccountId: mailboxId } },
    }).catch(() => null),
  ]);

  const bounceOf = (kind: string) => bounceRows.find((r) => r.kind === kind)?._count._all ?? 0;
  const uniqueOpeners = new Set(openRows.map((r) => r.recipientId)).size;
  const matchedReplies = replyRows.find((r) => r.matched)?._count._all ?? 0;
  const unmatchedReplies = replyRows.find((r) => !r.matched)?._count._all ?? 0;
  const hard = bounceOf("hard");
  const soft = bounceOf("soft");
  const other = bounceOf("other");

  const signals: MailboxHealthSignals = {
    accepted,
    attemptedBounces: accepted + hard + soft + other,
    hardBounces: hard,
    softBounces: soft,
    otherBounces: other,
    sendFailures: failRows,
    recentErrors: 0,
    dnsChecks: [],
  };

  // Sync-state error counts toward the score when it is an actionable error.
  let syncState: string | null = null;
  let lastInboundSync: Date | null = null;
  const cp = checkpoints as { syncState: string | null; lastSyncedAt: Date | null } | null;
  if (cp) {
    syncState = cp.syncState;
    lastInboundSync = cp.lastSyncedAt;
    if (cp.syncState === "error") signals.recentErrors = 1;
  }

  return {
    signals,
    lastSend: lastSentRow?.sentAt ?? null,
    opens: { unique: uniqueOpeners, total: openRows.length },
    replies: { matched: matchedReplies, unmatched: unmatchedReplies },
    syncState,
    lastInboundSync,
  };
}

// placeholder — replaced below with a concrete implementation that passes sync info.


export interface MailboxListOptions {
  userId: string;
  since?: Date;
}

export async function listMailboxHealth(options: MailboxListOptions): Promise<MailboxHealthRow[]> {
  const since = options.since ?? new Date(Date.now() - env.LEO_HEALTH_WINDOW_DAYS * 86_400_000);
  const rows: MailboxHealthRow[] = [];

  const [smtp, gmail, microsoft] = await Promise.all([
    prisma.smtpAccount.findMany({ where: { userId: options.userId }, orderBy: { email: "asc" } }),
    prisma.googleAccount.findMany({ where: { userId: options.userId }, orderBy: { googleEmail: "asc" } }),
    prisma.microsoftAccount.findMany({ where: { userId: options.userId }, orderBy: { microsoftEmail: "asc" } }),
  ]);

  const dnsByDomain = new Map<string, DnsCheck[]>();

  for (const acc of smtp) {
    const [data, checkpoints] = await Promise.all([
      collectMailboxSignals({
        userId: options.userId,
        mailboxId: acc.id,
        since,
        kind: "smtp",
        recipientWhere: { smtpAccountId: acc.id },
      }),
      prisma.mailboxSyncCheckpoint.findUnique({
        where: { provider_providerAccountId: { provider: "imap", providerAccountId: acc.id } },
      }),
    ]);
    const domain = domainOf(acc.email);
    const dnsChecks = dnsByDomain.get(domain) ?? (await checkDomainDns(domain)).checks;
    if (!dnsByDomain.has(domain)) dnsByDomain.set(domain, dnsChecks);
    data.signals.dnsChecks = dnsChecks;
    const replySyncNote =
      acc.imapHost && acc.imapStatus === "ok"
        ? null
        : !acc.imapHost
          ? "Reply synchronization not configured (no IMAP host)."
          : "IMAP configuration not connected — replies unavailable.";
    rows.push({
      mailboxId: acc.id,
      kind: "smtp",
      email: acc.email,
      connection: acc.status === "connected" ? "connected" : acc.status === "disconnected" ? "disconnected" : acc.status,
      domain,
      signals: data.signals,
      health: computeHealthScore(data.signals),
      lastSend: data.lastSend,
      lastInboundSync: checkpoints?.lastSyncedAt ?? null,
      syncState: checkpoints?.syncState ?? null,
      opens: data.opens,
      replies: data.replies,
      replySyncNote,
    });
  }

  for (const acc of gmail) {
    const data = await collectMailboxSignals({
      userId: options.userId,
      mailboxId: acc.id,
      since,
      kind: "gmail",
      recipientWhere: { campaign: { googleAccountId: acc.id } },
    });
    const domain = domainOf(acc.googleEmail);
    const dnsChecks = dnsByDomain.get(domain) ?? (await checkDomainDns(domain)).checks;
    if (!dnsByDomain.has(domain)) dnsByDomain.set(domain, dnsChecks);
    data.signals.dnsChecks = dnsChecks;
    const hasReadScope = acc.scopes?.includes("https://www.googleapis.com/auth/gmail.readonly");
    rows.push({
      mailboxId: acc.id,
      kind: "gmail",
      email: acc.googleEmail,
      connection: acc.status,
      domain,
      signals: data.signals,
      health: computeHealthScore(data.signals),
      lastSend: data.lastSend,
      lastInboundSync: data.lastInboundSync,
      syncState: data.syncState,
      opens: data.opens,
      replies: data.replies,
      replySyncNote: hasReadScope
        ? null
        : "Reply synchronization not configured — this account was connected before Gmail read access was added; reconnect it to sync replies.",
    });
  }

  for (const acc of microsoft) {
    const data = await collectMailboxSignals({
      userId: options.userId,
      mailboxId: acc.id,
      since,
      kind: "microsoft",
      recipientWhere: { campaign: { microsoftAccountId: acc.id } },
    });
    const domain = domainOf(acc.microsoftEmail);
    const dnsChecks = dnsByDomain.get(domain) ?? (await checkDomainDns(domain)).checks;
    if (!dnsByDomain.has(domain)) dnsByDomain.set(domain, dnsChecks);
    data.signals.dnsChecks = dnsChecks;
    rows.push({
      mailboxId: acc.id,
      kind: "microsoft",
      email: acc.microsoftEmail,
      connection: (acc as any).status ?? "connected",
      domain,
      signals: data.signals,
      health: computeHealthScore(data.signals),
      lastSend: data.lastSend,
      lastInboundSync: null,
      syncState: null,
      opens: data.opens,
      replies: { matched: 0, unmatched: 0 },
      replySyncNote: "Reply synchronization not configured for Microsoft accounts (no Mail.Read scope).",
    });
  }

  return rows;
}

/**
 * Full detail (trend + recent events) for one mailbox, ownership-checked.
 * Returns `null` when the mailbox does not belong to the user.
 */
export async function getMailboxHealthDetail(options: {
  userId: string;
  mailboxId: string;
  since?: Date;
}): Promise<MailboxHealthRow | null> {
  const row = await listMailboxHealth({ userId: options.userId, since: options.since });
  return row.find((r) => r.mailboxId === options.mailboxId) ?? null;
}

export interface MailboxActivity {
  opens: Array<{ at: Date; kind: string; recipient: string | null }>;
  replies: Array<{ at: Date; sender: string; subject: string | null; matched: boolean }>;
  bounces: Array<{ at: Date; kind: string; code: string | null }>;
  /** Per-day counts over the window (oldest → newest). */
  trend: Array<{ date: string; opens: number; replies: number; bounces: number }>;
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Recent events + a daily trend for one mailbox. Ownership is enforced by
 * filtering every query on `userId` AND the mailbox id, so a mailbox id from
 * another user returns nothing.
 */
export async function getMailboxActivity(opts: {
  userId: string;
  mailboxId: string;
  kind: MailboxKind;
  since: Date;
  limit?: number;
  /** Optional campaign filter for the event lists + trend. */
  campaignId?: string | null;
}): Promise<MailboxActivity> {
  const limit = opts.limit ?? 25;
  const replyProvider = opts.kind === "gmail" ? "gmail" : "imap";
  const includeReplies = opts.kind !== "microsoft";
  const campaignWhere = opts.campaignId ? { campaignId: opts.campaignId } : {};

  const [openRows, replyRows, bounceRows] = await Promise.all([
    prisma.emailOpenEvent.findMany({
      where: { userId: opts.userId, mailboxId: opts.mailboxId, createdAt: { gte: opts.since }, ...campaignWhere },
      select: { createdAt: true, kind: true, recipientId: true },
      orderBy: { createdAt: "desc" },
    }),
    includeReplies
      ? prisma.emailReplyEvent.findMany({
          where: {
            userId: opts.userId,
            provider: replyProvider,
            providerAccountId: opts.mailboxId,
            kind: "reply",
            createdAt: { gte: opts.since },
            ...campaignWhere,
          },
          select: { createdAt: true, sender: true, subject: true, matched: true },
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([] as Array<{ createdAt: Date; sender: string; subject: string | null; matched: boolean }>),
    prisma.bounceEvent.findMany({
      where: { userId: opts.userId, mailboxId: opts.mailboxId, at: { gte: opts.since }, ...campaignWhere },
      select: { at: true, kind: true, code: true },
      orderBy: { at: "desc" },
    }),
  ]);

  // Resolve recipient emails for the recent-open rows (new models carry no
  // relation, so this is an explicit second, ownership-scoped lookup).
  const recipientIds = Array.from(new Set(openRows.slice(0, limit).map((r) => r.recipientId)));
  const recipients = recipientIds.length
    ? await prisma.campaignRecipient.findMany({
        where: { id: { in: recipientIds }, campaign: { userId: opts.userId } },
        select: { id: true, recipient: true },
      })
    : [];
  const emailById = new Map(recipients.map((r) => [r.id, r.recipient] as const));

  const buckets = new Map<string, { opens: number; replies: number; bounces: number }>();
  const bump = (date: string, field: "opens" | "replies" | "bounces") => {
    const b = buckets.get(date) ?? { opens: 0, replies: 0, bounces: 0 };
    b[field] += 1;
    buckets.set(date, b);
  };
  for (const r of openRows) bump(dayKey(r.createdAt), "opens");
  for (const r of replyRows) bump(dayKey(r.createdAt), "replies");
  for (const r of bounceRows) bump(dayKey(r.at), "bounces");

  const trend = Array.from(buckets.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, counts]) => ({ date, ...counts }));

  return {
    opens: openRows.slice(0, limit).map((r) => ({
      at: r.createdAt,
      kind: r.kind,
      recipient: emailById.get(r.recipientId) ?? null,
    })),
    replies: replyRows.slice(0, limit).map((r) => ({
      at: r.createdAt,
      sender: r.sender,
      subject: r.subject,
      matched: r.matched,
    })),
    bounces: bounceRows.slice(0, limit).map((r) => ({ at: r.at, kind: r.kind, code: r.code })),
    trend,
  };
}