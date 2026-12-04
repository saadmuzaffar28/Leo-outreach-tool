import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { decryptSmtpCredentials, sendSmtpMail, smtpSenderName, type SmtpSecurity } from "@/lib/smtp";
import { stripQuotedReply } from "@/lib/analytics/reply-worker";

/**
 * Unified inbox: every lead reply that arrived in any of the user's mailboxes
 * (EmailReplyEvent rows written by the reply sync), plus replies sent back
 * from Leo (InboxSentReply).
 */

export type InboxView = "all" | "leads" | "unread" | "spam" | "archived";

export interface InboxListItem {
  id: string;
  sender: string;
  fromName: string | null;
  subject: string | null;
  snippet: string | null;
  receivedAt: string;
  isRead: boolean;
  archived: boolean;
  mailbox: string | null;
  matched: boolean;
  campaignId: string | null;
  campaignName: string | null;
  leadName: string | null;
  practiceName: string | null;
  repliedByUs: boolean;
  kind: string;
  folder: string;
  /** The reply reads like an opt-out request ("unsubscribe", "no thanks"…). */
  optOut: boolean;
}

/**
 * Does this reply ask us to stop? Matches the usual wording of an opt-out
 * ("unsubscribe", "remove me", "no thanks", "not interested", "stop emailing")
 * in the subject or the reply text (quoted history excluded), so the inbox can
 * flag it and offer Suppress. A hint only: nothing is suppressed automatically.
 */
const OPT_OUT_RE =
  /\b(unsubscribe|opt[\s-]?out|remove (me|us|my email|this email)|take (me|us) off|(please )?stop (emailing|e-?mailing|contacting|sending)|do not (email|contact)|don'?t (email|contact)|no,? thanks?|no thank you|not interested|no longer interested|leave me alone|wrong (person|contact)|not the right person)\b/i;

export function looksLikeOptOut(subject: string | null | undefined, text: string | null | undefined): boolean {
  const head = (text ?? "").slice(0, 600);
  return OPT_OUT_RE.test(`${subject ?? ""}
${head}`);
}

export async function listInbox(
  userId: string,
  opts: { view?: InboxView; mailbox?: string; q?: string; take?: number; before?: string },
): Promise<{ items: InboxListItem[]; unread: number; nextBefore: string | null }> {
  const take = Math.min(Math.max(opts.take ?? 50, 1), 100);
  const where: Prisma.EmailReplyEventWhereInput = { userId };
  if (opts.view === "archived") where.archivedAt = { not: null };
  else where.archivedAt = null;
  if (opts.view === "unread") where.isRead = false;
  if (opts.view === "leads") where.kind = "reply";
  if (opts.view === "spam") where.folder = "spam";
  if (opts.mailbox) where.toEmail = { equals: opts.mailbox, mode: "insensitive" };
  const q = opts.q?.trim();
  if (q) {
    where.OR = [
      { sender: { contains: q, mode: "insensitive" } },
      { fromName: { contains: q, mode: "insensitive" } },
      { subject: { contains: q, mode: "insensitive" } },
      { bodyText: { contains: q, mode: "insensitive" } },
    ];
  }
  if (opts.before) {
    const d = new Date(opts.before);
    if (!Number.isNaN(d.getTime())) where.receivedAt = { lt: d };
  }

  const [rows, unread] = await Promise.all([
    prisma.emailReplyEvent.findMany({
      where,
      orderBy: { receivedAt: "desc" },
      take: take + 1,
      include: { _count: { select: { sentReplies: true } } },
    }),
    prisma.emailReplyEvent.count({ where: { userId, archivedAt: null, isRead: false } }),
  ]);
  const page = rows.slice(0, take);

  const campaignIds = Array.from(new Set(page.map((r) => r.campaignId).filter((x): x is string => !!x)));
  const recipientIds = Array.from(new Set(page.map((r) => r.recipientId).filter((x): x is string => !!x)));
  const [campaigns, recipients, smtp] = await Promise.all([
    campaignIds.length
      ? prisma.campaign.findMany({ where: { id: { in: campaignIds }, userId }, select: { id: true, name: true } })
      : [],
    recipientIds.length
      ? prisma.campaignRecipient.findMany({
          where: { id: { in: recipientIds } },
          select: { id: true, lead: { select: { firstName: true, lastName: true, practiceName: true } } },
        })
      : [],
    prisma.smtpAccount.findMany({ where: { userId }, select: { id: true, email: true } }),
  ]);
  const campaignName = new Map(campaigns.map((c) => [c.id, c.name]));
  const leadBy = new Map(recipients.map((r) => [r.id, r.lead]));
  const mailboxById = new Map(smtp.map((s) => [s.id, s.email]));

  const items: InboxListItem[] = page.map((r) => {
    const lead = r.recipientId ? leadBy.get(r.recipientId) : null;
    return {
      id: r.id,
      sender: r.sender,
      fromName: r.fromName,
      subject: r.subject,
      snippet: r.snippet,
      receivedAt: r.receivedAt.toISOString(),
      isRead: r.isRead,
      archived: r.archivedAt !== null,
      mailbox: r.toEmail ?? mailboxById.get(r.providerAccountId) ?? null,
      matched: r.matched,
      campaignId: r.campaignId,
      campaignName: r.campaignId ? campaignName.get(r.campaignId) ?? null : null,
      leadName: lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ") || null : null,
      practiceName: lead?.practiceName ?? null,
      repliedByUs: r._count.sentReplies > 0,
      kind: r.kind,
      folder: r.folder,
      optOut: r.kind === "reply" && looksLikeOptOut(r.subject, r.snippet),
    };
  });
  const nextBefore = rows.length > take ? page[page.length - 1].receivedAt.toISOString() : null;
  return { items, unread, nextBefore };
}

export async function getInboxMessage(userId: string, id: string) {
  const row = await prisma.emailReplyEvent.findFirst({
    where: { id, userId },
    include: { sentReplies: { orderBy: { sentAt: "asc" } } },
  });
  if (!row) return null;

  const [recipient, mailbox] = await Promise.all([
    row.recipientId
      ? prisma.campaignRecipient.findUnique({
          where: { id: row.recipientId },
          select: {
            subject: true,
            sentAt: true,
            recipient: true,
            campaign: { select: { id: true, name: true } },
            lead: { select: { id: true, firstName: true, lastName: true, practiceName: true, phone: true } },
          },
        })
      : null,
    row.provider === "imap"
      ? prisma.smtpAccount.findFirst({ where: { id: row.providerAccountId, userId }, select: { email: true } })
      : null,
  ]);

  // Every other message from the same sender, newest first, for context.
  const history = await prisma.emailReplyEvent.findMany({
    where: { userId, sender: { equals: row.sender, mode: "insensitive" }, id: { not: row.id } },
    orderBy: { receivedAt: "desc" },
    take: 10,
    select: { id: true, subject: true, snippet: true, receivedAt: true },
  });

  const contactEmails = removableEmails(row.sender, recipient?.recipient);
  const suppressedCount = await prisma.suppression.count({ where: { userId, email: { in: contactEmails } } });

  const full = row.bodyText ?? "";
  return {
    id: row.id,
    sender: row.sender,
    fromName: row.fromName,
    subject: row.subject,
    receivedAt: row.receivedAt.toISOString(),
    mailbox: row.toEmail ?? mailbox?.email ?? null,
    canReply: row.provider === "imap" && Boolean(mailbox),
    isRead: row.isRead,
    archived: row.archivedAt !== null,
    suppressed: suppressedCount > 0,
    matched: row.matched,
    kind: row.kind,
    folder: row.folder,
    body: full ? stripQuotedReply(full) : null,
    optOut: row.kind === "reply" && looksLikeOptOut(row.subject, full ? stripQuotedReply(full) : row.snippet),
    fullBody: full || null,
    bodyMissing: row.bodyText === null,
    original: recipient
      ? {
          subject: recipient.subject,
          sentAt: recipient.sentAt?.toISOString() ?? null,
          campaign: recipient.campaign,
          lead: recipient.lead,
        }
      : null,
    sentReplies: row.sentReplies.map((s) => ({
      id: s.id,
      fromEmail: s.fromEmail,
      bodyText: s.bodyText,
      sentAt: s.sentAt.toISOString(),
    })),
    history: history.map((h) => ({ ...h, receivedAt: h.receivedAt.toISOString() })),
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export class InboxReplyError extends Error {}

/**
 * Answer a lead from the mailbox their message arrived in, threaded into the
 * same conversation (In-Reply-To / References), with that mailbox's signature.
 */
export async function sendInboxReply(userId: string, id: string, bodyText: string) {
  const text = bodyText.replace(/\r\n/g, "\n").trim();
  if (!text) throw new InboxReplyError("Write a reply first.");
  if (text.length > 20_000) throw new InboxReplyError("Reply is too long.");

  const event = await prisma.emailReplyEvent.findFirst({ where: { id, userId } });
  if (!event) throw new InboxReplyError("Message not found.");
  if (event.provider !== "imap") throw new InboxReplyError("Replies can only be sent from SMTP mailboxes.");
  const account = await prisma.smtpAccount.findFirst({ where: { id: event.providerAccountId, userId } });
  if (!account) throw new InboxReplyError("The mailbox this message arrived in is no longer connected.");

  const baseSubject = (event.subject ?? "").trim();
  const subject = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject || "your message"}`;
  const msgId = event.messageHeaderId?.trim() || undefined;
  const references = [event.references?.trim(), msgId].filter(Boolean).join(" ") || undefined;

  const signature = account.signatureEnabled && account.signatureHtml ? account.signatureHtml : "";
  const html =
    `<div>${escapeHtml(text).replace(/\n/g, "<br>")}</div>` + (signature ? `<br><div>${signature}</div>` : "");

  const cred = decryptSmtpCredentials({
    usernameEncrypted: account.usernameEncrypted,
    passwordEncrypted: account.passwordEncrypted,
  });
  const result = await sendSmtpMail(
    {
      email: account.email,
      host: account.host,
      port: account.port,
      security: account.security as SmtpSecurity,
      username: cred.username,
      password: cred.password,
    },
    {
      to: event.sender,
      subject,
      html,
      text,
      fromName: smtpSenderName(account),
      inReplyTo: msgId,
      references,
    },
  );

  const saved = await prisma.inboxSentReply.create({
    data: {
      userId,
      replyEventId: event.id,
      smtpAccountId: account.id,
      fromEmail: account.email,
      toEmail: event.sender,
      subject,
      bodyText: text,
      messageId: result.messageId,
    },
  });
  await prisma.emailReplyEvent.update({ where: { id: event.id }, data: { isRead: true } });
  return { id: saved.id, sentAt: saved.sentAt.toISOString(), fromEmail: account.email };
}

export async function unreadInboxCount(userId: string): Promise<number> {
  return prisma.emailReplyEvent.count({ where: { userId, archivedAt: null, isRead: false } });
}

/** The sender plus the address the campaign emailed, if different (lowercased, deduped). */
function removableEmails(sender: string, campaignAddress?: string | null): string[] {
  return Array.from(new Set([sender, campaignAddress].filter((v): v is string => Boolean(v)).map((e) => e.trim().toLowerCase())));
}

/**
 * "Remove this email": the person asked not to be contacted again.
 * Suppresses the sender (and the address the campaign emailed, if different),
 * and stops every follow-up still due to them. The message stays in the inbox.
 */
export async function removeInboxContact(userId: string, id: string): Promise<{ emails: string[]; followUpsStopped: number } | null> {
  const row = await prisma.emailReplyEvent.findFirst({ where: { id, userId }, select: { id: true, sender: true, recipientId: true } });
  if (!row) return null;
  const original = row.recipientId
    ? await prisma.campaignRecipient.findUnique({ where: { id: row.recipientId }, select: { recipient: true } })
    : null;
  const emails = removableEmails(row.sender, original?.recipient);
  for (const email of emails) {
    await prisma.suppression.upsert({
      where: { userId_email: { userId, email } },
      update: { reason: "Asked to be removed (replied)" },
      create: { userId, email, reason: "Asked to be removed (replied)" },
    });
  }
  const recipients = await prisma.campaignRecipient.findMany({
    where: {
      campaign: { userId },
      followUpStoppedAt: null,
      OR: emails.map((e) => ({ recipient: { equals: e, mode: "insensitive" as const } })),
    },
    select: { id: true },
  });
  const { stopRecipientFollowUps } = await import("@/lib/followups/service");
  for (const r of recipients) await stopRecipientFollowUps(r.id, "removal_requested");
  return { emails, followUpsStopped: recipients.length };
}
