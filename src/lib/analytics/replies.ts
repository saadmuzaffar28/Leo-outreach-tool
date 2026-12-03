/**
 * Reply attribution and idempotent reply ingestion (Gmail + IMAP).
 *
 * ATTRIBUTION: an inbound message is attributed to a campaign recipient only
 * when its In-Reply-To or References headers carry OUR Message-ID token
 * (`leo-<trackingId>@mailbox-domain`, which the send path wrote into the
 * outbound Message-ID header). The token maps back to exactly one recipient.
 * This is the ONLY association this module ever makes — an unrelated email in
 * the mailbox is never treated as a campaign reply, and a reply-shaped
 * message that carries no token is stored `matched=false` for human review
 * rather than guessed at.
 *
 * EXCLUSIONS:
 *  - Automatic replies (out-of-office / RFC 3834 `Auto-Submitted`) and bounce
 *    notifications / DSNs are classified by `classifyInbound` and NEVER counted
 *    as genuine replies — they echo the original Message-ID, so without this
 *    they would otherwise be attributed to a recipient and inflate the count.
 *  - Warm-up messages are excluded structurally: their Message-IDs carry an
 *    `X-Leo-Warmup-Job` value, never a `leo-<trackingId>` token of 20+ chars
 *    (see tracking.ts), and a reply referencing a `<warmup-…>` Message-ID is
 *    dropped by `referencesWarmupMessage` rather than filed for review.
 *  - Messages the mailbox sent to itself (delivery notifications etc.) are
 *    skipped by the caller before attribution.
 *  - Outbound Sent items are never scanned (only INBOX is).
 *
 * IDEMPOTENCY: `@@unique(provider, providerAccountId, externalId)` makes
 * ingestion idempotent — a re-scan can never double-count, and concurrent
 * workers cannot race into duplicates.
 */

import { prisma } from "@/lib/prisma";
import { extractTrackingTokens } from "@/lib/analytics/tracking";

export type ReplyProvider = "gmail" | "imap";

/** Identifiers/headers parsed from an inbound message (bodies never read). */
export interface InboundReplyHeaders {
  messageHeaderId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  sender?: string | null;
  subject?: string | null;
  receivedAt?: Date | null;
  /** RFC 3834 `Auto-Submitted` (auto-replied / auto-generated / auto-notified). */
  autoSubmitted?: string | null;
  /** `Precedence` (bulk / junk / auto_reply / list) — an automation signal. */
  precedence?: string | null;
  /** `Return-Path`; the null sender `<>` marks an auto-generated bounce/DSN. */
  returnPath?: string | null;
  /** `Content-Type`; `multipart/report; report-type=delivery-status` is a DSN. */
  contentType?: string | null;
  /** `X-Autoreply` / `X-Autorespond` — legacy auto-reply markers. */
  xAutoreply?: string | null;
}

/** How an inbound message is treated before any campaign attribution. */
export type InboundKind = "reply" | "auto_reply" | "bounce";

const DSN_SUBJECT =
  /^(undeliverable|delivery status notification|delivery has failed|delivery incomplete|mail delivery (failed|failure)|returned mail|failure notice|message not delivered|address not found|not delivered|delivery failure|unable to deliver)\b/i;
const AUTO_SUBJECT =
  /^(re:\s*)?(auto(matic)?[-\s]?(reply|response|replied)|out of (the )?office|ooo\b|away from|on (holiday|vacation)|abwesenheit|abwesend|autorespond|auto-reply|vacation reply)\b/i;
const BOUNCE_SENDER = /^(mailer-daemon|postmaster|mail-daemon|maildelivery|no-?reply-daemon)/i;

function headerTrue(value: string | null | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v !== "" && v !== "no";
}

/**
 * Classify an inbound message by its automation headers, BEFORE any
 * attribution. This is deliberately independent of our tracking token: an
 * out-of-office auto-reply and a bounce/DSN both echo the original Message-ID,
 * so they WOULD otherwise match our token and inflate the genuine reply count.
 *
 * Heuristics (documented, conservative):
 *  - BOUNCE: a delivery-status report (`multipart/report` + report-type
 *    delivery-status), the null envelope sender `Return-Path: <>`, a
 *    mailer-daemon/postmaster sender, or an "Undeliverable"/"Delivery Status
 *    Notification" subject.
 *  - AUTO_REPLY: RFC 3834 `Auto-Submitted` (anything other than "no"),
 *    `X-Autoreply`/`X-Autorespond`, `Precedence: bulk|junk|auto_reply|list`,
 *    or an out-of-office / auto-reply subject.
 *  - Otherwise REPLY.
 *
 * Bounce is checked first because a DSN may also carry an Auto-Submitted value.
 */
export function classifyInbound(headers: InboundReplyHeaders): InboundKind {
  const contentType = (headers.contentType ?? "").toLowerCase();
  const precedence = (headers.precedence ?? "").trim().toLowerCase();
  const returnPath = (headers.returnPath ?? "").trim();
  const sender = headers.sender ?? "";

  if (
    (contentType.includes("multipart/report") && contentType.includes("delivery-status")) ||
    returnPath === "<>" ||
    BOUNCE_SENDER.test(sender) ||
    DSN_SUBJECT.test((headers.subject ?? "").trim())
  ) {
    return "bounce";
  }

  if (
    headerTrue(headers.autoSubmitted) ||
    headerTrue(headers.xAutoreply) ||
    ["bulk", "junk", "auto_reply", "list"].includes(precedence) ||
    AUTO_SUBJECT.test((headers.subject ?? "").trim())
  ) {
    return "auto_reply";
  }

  return "reply";
}

/**
 * True when a reference header points at one of our WARM-UP Message-IDs
 * (`<warmup-<jobId>@domain>`, see warmup/messages.buildWarmupMessageId).
 * Warm-up traffic is never campaign traffic, so a reply to a warm-up message
 * must not pollute the "requires review" bucket.
 */
export function referencesWarmupMessage(value: string | null | undefined): boolean {
  if (!value) return false;
  return /<\s*warmup-[^>@\s]+@/i.test(value);
}

export type UnmatchedReason =
  | "no_reference" // looks reply-shaped (subject) but has no In-Reply-To/References
  | "token_not_found" // has references but none carry our tracking token
  | "sender_is_mailbox"; // sender equals the receiving mailbox itself

/**
 * Try to attribute an inbound reply to a campaign recipient of `userId` via
 * our tracking tokens. Returns null when nothing matches.
 */
export async function attributeReply(
  userId: string,
  headers: InboundReplyHeaders,
): Promise<{ campaignId: string; recipientId: string } | null> {
  const tokens = [
    ...extractTrackingTokens(headers.inReplyTo),
    ...extractTrackingTokens(headers.references),
  ];
  if (tokens.length === 0) return null;
  for (const token of tokens) {
    const recipient = await prisma.campaignRecipient.findFirst({
      where: { trackingId: token, campaign: { userId } },
      select: { id: true, campaignId: true },
    });
    if (recipient) {
      return { campaignId: recipient.campaignId, recipientId: recipient.id };
    }
  }
  return null;
}

/** Every `<…>` Message-ID in an In-Reply-To / References header. */
function messageIdsIn(value: string | null | undefined): string[] {
  if (!value) return [];
  return Array.from(value.matchAll(/<[^<>\s]+>/g), (m) => m[0]);
}

/**
 * Attribution for sends that carry no tracking token: the reply's
 * In-Reply-To/References names the Message-ID we stored for a send, or else
 * the sender is a lead this user already emailed (latest send wins).
 */
export async function attributeByMessageIdOrSender(
  userId: string,
  headers: InboundReplyHeaders,
  sender: string,
): Promise<{ campaignId: string; recipientId: string } | null> {
  const ids = [...messageIdsIn(headers.inReplyTo), ...messageIdsIn(headers.references)];
  if (ids.length > 0) {
    const bare = ids.map((id) => id.slice(1, -1));
    const byId = await prisma.campaignRecipient.findFirst({
      where: {
        campaign: { userId },
        OR: [
          { googleMessageId: { in: [...ids, ...bare] } },
          { trackingMessageId: { in: [...ids, ...bare] } },
        ],
      },
      select: { id: true, campaignId: true },
    });
    if (byId) return { campaignId: byId.campaignId, recipientId: byId.id };
  }
  if (!sender) return null;
  const bySender = await prisma.campaignRecipient.findFirst({
    where: {
      campaign: { userId },
      recipient: { equals: sender, mode: "insensitive" },
      sentAt: { not: null },
      isTest: false,
    },
    orderBy: { sentAt: "desc" },
    select: { id: true, campaignId: true },
  });
  return bySender ? { campaignId: bySender.campaignId, recipientId: bySender.id } : null;
}

export interface RecordReplyInput {
  userId: string;
  provider: ReplyProvider;
  providerAccountId: string;
  /** Provider-side dedupe key (Gmail message id / IMAP inbound Message-ID-or-uid). */
  externalId: string;
  headers: InboundReplyHeaders;
  attribution?: { campaignId: string; recipientId: string } | null;
  unmatchedReason?: UnmatchedReason | null;
  /** Follow-up step (1..5) this reply answered; null = the initial email. */
  followUpStep?: number | null;
  /** Unified inbox fields (body, display name, receiving mailbox). */
  inbox?: { fromName: string | null; toEmail: string; bodyText: string; snippet: string | null };
}

/**
 * Highest follow-up step already SENT to a recipient, or null when none was.
 * Used to attribute a reply when its Message-ID suffix could not be parsed.
 */
export async function latestSentFollowUpStep(recipientId: string): Promise<number | null> {
  const job = await prisma.followUpJob.findFirst({
    where: { recipientId, status: "sent" },
    orderBy: { stepNumber: "desc" },
    select: { stepNumber: true },
  });
  return job?.stepNumber ?? null;
}

export async function recordReply(
  input: RecordReplyInput,
): Promise<"created" | "already-exists"> {
  const sender = input.headers.sender?.trim();
  if (!sender) return "already-exists";

  const existing = await prisma.emailReplyEvent.findUnique({
    where: {
      provider_providerAccountId_externalId: {
        provider: input.provider,
        providerAccountId: input.providerAccountId,
        externalId: input.externalId,
      },
    },
    select: { id: true },
  });
  if (existing) return "already-exists";

  await prisma.emailReplyEvent.create({
    data: {
      userId: input.userId,
      provider: input.provider,
      providerAccountId: input.providerAccountId,
      externalId: input.externalId,
      messageHeaderId: input.headers.messageHeaderId?.trim() || null,
      inReplyTo: input.headers.inReplyTo?.trim() || null,
      references: input.headers.references?.trim() || null,
      sender,
      subject: input.headers.subject?.trim() ? input.headers.subject.trim().slice(0, 200) : null,
      receivedAt: input.headers.receivedAt ?? new Date(),
      campaignId: input.attribution?.campaignId ?? null,
      recipientId: input.attribution?.recipientId ?? null,
      matched: Boolean(input.attribution),
      unmatchedReason: input.attribution ? null : (input.unmatchedReason ?? "token_not_found"),
      followUpStep: input.followUpStep ?? null,
      ...(input.inbox ?? {}),
    },
  });
  return "created";
}