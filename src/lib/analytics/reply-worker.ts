/**
 * Reply-sync worker — background poller for inbound campaign replies.
 *
 * Mirrors the existing DB-polling architecture (campaign / warmup / verify
 * workers): a dedicated process, safe to run alongside every other worker,
 * with per-mailbox error checkpoints so a broken mailbox (expired OAuth,
 * IMAP auth failure, rate limit) NEVER crashes the loop and never stalls the
 * campaign worker.
 *
 * TWO INBOUND PATHS:
 *  - Gmail: authenticated Gmail API (reusing the existing OAuth client).
 *    Requires the `gmail.readonly` scope, which NEW connections grant. Legacy
 *    accounts keep their stored send-only scopes and are checkpointed as
 *    "unavailable" until reconnected — never guessed.
 *  - IMAP: reuses the warm-up IMAP client (same configuration fields, same
 *    ImapFlow options) for SMTP mailboxes that have IMAP configured. A
 *    mailbox with no IMAP config is "unavailable", never assumed.
 *
 * SAFETY:
 *  - Only INBOX is read. Sent items, warm-up sends and other mailboxes are
 *    never scanned. Message BODIES are never fetched or stored.
 *  - Warm-up traffic cannot be counted: warm-up Message-IDs carry an
 *    X-Leo-Warmup-Job value, never a 20+ char `leo-*` token (tracking.ts),
 *    and warm-up replies come from pool mailboxes, not campaign recipients.
 *  - Ingestion is idempotent via @@unique(provider, providerAccountId,
 *    externalId); re-scans cannot double-count.
 *  - A reply is attributed ONLY by our token in In-Reply-To/References.
 *    Reply-shaped messages without a token are stored unmatched for review.
 *  - Automatic replies (out-of-office) and bounce/DSN messages are excluded by
 *    `classifyInbound` BEFORE attribution, so they never count as genuine
 *    replies even though they carry our Message-ID. Only the automation headers
 *    (Auto-Submitted, Precedence, Return-Path, Content-Type, X-Autoreply) are
 *    read for this; message bodies are never fetched.
 *  - Bounded retention: event rows older than TRACKING_RETENTION_DAYS are
 *    purged here (aggregates are recomputed live, so nothing displayed breaks).
 */

import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";
import { ImapFlow } from "imapflow";
import { decryptAccount, getAuthorizedOAuthClient, GMAIL_READ_SCOPE, type DecryptedAccount } from "@/lib/google";
import { imapConfigFor } from "@/lib/warmup/imap";
import {
  attributeReply,
  attributeByMessageIdOrSender,
  recordReply,
  classifyInbound,
  latestSentFollowUpStep,
  referencesWarmupMessage,
  type ReplyProvider,
  type InboundReplyHeaders,
} from "@/lib/analytics/replies";
import { extractFollowUpStep, referencesTrackingToken } from "@/lib/analytics/tracking";

/**
 * Headers needed to (a) attribute a reply to our Message-ID token and (b)
 * exclude automatic replies and bounce/Delivery Status Notifications. These are
 * the headers read for every message. The full message is downloaded only for
 * mail recorded as a reply, so the unified inbox can show its body.
 */
const INBOUND_HEADER_NAMES = [
  "In-Reply-To",
  "References",
  "Message-ID",
  "Subject",
  "From",
  "Date",
  "Auto-Submitted",
  "Precedence",
  "Return-Path",
  "Content-Type",
  "X-Autoreply",
  "X-Autorespond",
] as const;

const MAX_GMAIL_PER_PASS = 100;
const MAX_IMAP_PER_PASS = 200;

export type MailboxSyncResult =
  | { ok: true; scanned: number; nextCursor: string | null; lastUid: number | null; more?: boolean }
  | { ok: false; error: string; unavailable: boolean };

export interface SyncCheckpointState {
  lastSyncedAt: Date | null;
  lastCursor: string | null;
  lastUid: number | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dayString(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "/");
}

/** lastCursor stores `{"d":"YYYY/MM/DD","t":"<pageToken>"}` so a stale token for an older query date is never reused. */
function encodeCursor(dateStr: string, token: string): string {
  return JSON.stringify({ d: dateStr, t: token });
}
function decodeCursor(cursor: string | null): { d: string; t: string | null } {
  if (!cursor) return { d: "", t: null };
  try {
    const p = JSON.parse(cursor) as { d?: unknown; t?: unknown };
    return { d: typeof p.d === "string" ? p.d : "", t: typeof p.t === "string" ? p.t : null };
  } catch {
    return { d: "", t: null };
  }
}

function normalizeEmail(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function fromHeader(headers: Record<string, unknown>, name: string): string | null {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? null;
  return (v as string | undefined) ?? null;
}

function extractAddress(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = value.match(/<([^<>@\s]+@[^<>]+)>/);
  return (m ? m[1] : value.trim().split(/\s+/).pop())?.trim() ?? null;
}

/**
 * Build the header record the ingestion path consumes from a case-insensitive
 * header getter. `rawFrom` is the raw From header value (address extraction is
 * done here); `get` returns the first value for a lower-case header name.
 */
function inboundHeadersFrom(
  get: (name: string) => string | null,
  receivedAt: Date | null,
  rawFrom: string | null,
): InboundReplyHeaders {
  return {
    messageHeaderId: get("message-id"),
    inReplyTo: get("in-reply-to"),
    references: get("references"),
    sender: extractAddress(rawFrom) ?? null,
    subject: get("subject"),
    receivedAt,
    autoSubmitted: get("auto-submitted"),
    precedence: get("precedence"),
    returnPath: get("return-path"),
    contentType: get("content-type"),
    xAutoreply: get("x-autoreply") ?? get("x-autorespond"),
  };
}

function looksLikeReply(headers: InboundReplyHeaders): boolean {
  if (headers.inReplyTo || headers.references) return true;
  return /^(re|sv|aw|antw|答复)[:\s]/i.test(headers.subject ?? "");
}

/**
 * Classify + persist one inbound message. Shared by the Gmail and IMAP paths.
 * Returns "recorded" | "skipped".
 *
 * EXCLUSIONS (in order):
 *  1. no sender, or the mailbox's own address;
 *  2. automatic replies (out-of-office / RFC 3834 Auto-Submitted) and bounce
 *     notifications (DSNs) — these echo the original Message-ID and would
 *     otherwise be attributed as genuine replies;
 *  3. warm-up references (`<warmup-…>`) — internal traffic, never campaign;
 *  then attribution by our `leo-<token>` Message-ID, and finally the
 *  unmatched "requires review" bucket for reply-shaped mail we cannot own.
 *
 * @internal exported for the reply-worker tests.
 */
export async function ingestInboundMessage(opts: {
  userId: string;
  provider: ReplyProvider;
  providerAccountId: string;
  externalId: string;
  mailboxSelfEmail: string;
  headers: InboundReplyHeaders;
  /** Every connected mailbox address; mail between them is warm-up traffic. */
  ownMailboxes?: Set<string>;
  /** Fetches the body for the unified inbox; only called for recorded mail. */
  loadBody?: () => Promise<InboxBody | null>;
  /** IMAP folder the message came from (unified inbox). */
  folder?: "inbox" | "spam";
}): Promise<"recorded" | "skipped"> {
  const sender = normalizeEmail(opts.headers.sender);
  if (!sender) return "skipped";
  // Delivery notifications / self-sent copies are not campaign replies.
  if (sender === normalizeEmail(opts.mailboxSelfEmail)) return "skipped";
  // Mail from another of our own mailboxes is warm-up, never a lead reply.
  if (opts.ownMailboxes?.has(sender)) return "skipped";

  // Inbox mode (a body loader is present): attribute by Message-ID or sender
  // as well as by tracking token, so replies to untracked sends still land.
  if (opts.loadBody) return ingestForInbox(opts as Required<typeof opts>, sender);

  // Automatic replies and bounce/DSN messages are NEVER genuine replies, even
  // when they carry our Message-ID token. Excluded before any attribution.
  const kind = classifyInbound(opts.headers);
  if (kind !== "reply") return "skipped";

  const hasOurToken =
    referencesTrackingToken(opts.headers.inReplyTo) ||
    referencesTrackingToken(opts.headers.references);

  // Warm-up replies point at a `<warmup-…>` Message-ID, never our token — they
  // must not land in the campaign "requires review" bucket.
  if (!hasOurToken && (referencesWarmupMessage(opts.headers.inReplyTo) || referencesWarmupMessage(opts.headers.references))) {
    return "skipped";
  }

  if (hasOurToken) {
    const attribution = await attributeReply(opts.userId, opts.headers);
    // Which step did this reply answer? The Message-ID suffix is authoritative;
    // when it cannot be parsed, fall back to the latest step actually sent.
    const fromHeader =
      extractFollowUpStep(opts.headers.inReplyTo) ??
      extractFollowUpStep(opts.headers.references);
    const followUpStep = attribution
      ? (fromHeader ?? (await latestSentFollowUpStep(attribution.recipientId)))
      : null;
    await recordReply({
      userId: opts.userId,
      provider: opts.provider,
      providerAccountId: opts.providerAccountId,
      externalId: opts.externalId,
      headers: opts.headers,
      attribution,
      unmatchedReason: attribution ? null : "token_not_found",
      followUpStep,
    });
    return "recorded";
  }

  // Reply-shaped but no token we own → unmatched bucket for human review.
  if (looksLikeReply(opts.headers)) {
    await recordReply({
      userId: opts.userId,
      provider: opts.provider,
      providerAccountId: opts.providerAccountId,
      externalId: opts.externalId,
      headers: opts.headers,
      attribution: null,
      unmatchedReason: "no_reference",
    });
    return "recorded";
  }

  return "skipped"; // unrelated mail — never recorded
}

export interface InboxBody {
  fromName: string | null;
  text: string;
}

const BODY_MAX_CHARS = 50_000;

/** What a message is, for the unified inbox. */
export type InboxKind = "reply" | "auto_reply" | "bounce" | "other";

/**
 * The inbox variant of ingestion. EVERY message is kept (except warm-up mail
 * between our own mailboxes and the mailbox's own copies), with a kind:
 *   reply      a person answering, or writing in reply-shape / from a lead;
 *   auto_reply out-of-office and other automatic answers;
 *   bounce     delivery failure notices;
 *   other      everything else (new mail from anyone).
 * Attribution to a campaign send tries our tracking token, then the stored
 * Message-ID, then the sender being a lead we emailed. ONLY kind "reply" rows
 * are matched=true, so campaign reply stats and follow-up stops are unchanged
 * by auto-replies, bounces and other mail. A row recorded before the inbox
 * existed gets its body and attribution filled in on a rescan.
 */
async function ingestForInbox(
  opts: {
    userId: string;
    provider: ReplyProvider;
    providerAccountId: string;
    externalId: string;
    mailboxSelfEmail: string;
    headers: InboundReplyHeaders;
    loadBody: () => Promise<InboxBody | null>;
    folder?: "inbox" | "spam";
  },
  sender: string,
): Promise<"recorded" | "skipped"> {
  const hasOurToken =
    referencesTrackingToken(opts.headers.inReplyTo) ||
    referencesTrackingToken(opts.headers.references);
  // Warm-up threads reference a `<warmup-…>` Message-ID: internal traffic.
  if (!hasOurToken && (referencesWarmupMessage(opts.headers.inReplyTo) || referencesWarmupMessage(opts.headers.references))) {
    return "skipped";
  }

  const attribution =
    (hasOurToken ? await attributeReply(opts.userId, opts.headers) : null) ??
    (await attributeByMessageIdOrSender(opts.userId, opts.headers, sender));

  const classified = classifyInbound(opts.headers);
  // Bounce notices: not shown in the inbox, but acted on — the failed address
  // is suppressed and its follow-ups stopped, so it is never emailed again.
  if (classified === "bounce") {
    try {
      const body = await opts.loadBody();
      if (body) await handleBounceNotice(opts.userId, opts.mailboxSelfEmail, body.text);
    } catch (err) {
      console.error("[reply-worker] bounce handling failed", err instanceof Error ? err.message : "unknown");
    }
    return "skipped";
  }
  // DMARC aggregate reports are noise in the inbox.
  if (isDmarcReport(sender, opts.headers.subject)) return "skipped";
  const kind: InboxKind =
    classified !== "reply"
      ? classified
      : attribution || hasOurToken || looksLikeReply(opts.headers)
        ? "reply"
        : "other";
  const isReply = kind === "reply";
  const folder = opts.folder ?? "inbox";

  const existing = await prisma.emailReplyEvent.findUnique({
    where: {
      provider_providerAccountId_externalId: {
        provider: opts.provider,
        providerAccountId: opts.providerAccountId,
        externalId: opts.externalId,
      },
    },
    select: { id: true, bodyText: true, matched: true, recipientId: true },
  });
  const attributionIsNew = Boolean(attribution) && !existing?.recipientId;
  if (existing && existing.bodyText !== null && !attributionIsNew) return "recorded";

  let body: InboxBody | null = null;
  try {
    body = await opts.loadBody();
  } catch (err) {
    console.error("[reply-worker] body fetch failed", err instanceof Error ? err.message : "unknown");
  }
  const inbox = {
    fromName: body?.fromName?.slice(0, 200) || null,
    toEmail: opts.mailboxSelfEmail,
    bodyText: body ? body.text.slice(0, BODY_MAX_CHARS) : "",
    snippet: body ? replySnippet(body.text) : null,
    kind,
    folder,
  };

  const followUpStep =
    attribution && isReply
      ? (extractFollowUpStep(opts.headers.inReplyTo) ??
        extractFollowUpStep(opts.headers.references) ??
        (await latestSentFollowUpStep(attribution.recipientId)))
      : null;
  const link = attribution
    ? {
        campaignId: attribution.campaignId,
        recipientId: attribution.recipientId,
        matched: isReply,
        unmatchedReason: isReply ? null : "no_reference",
        followUpStep,
      }
    : {};

  if (existing) {
    await prisma.emailReplyEvent.update({
      where: { id: existing.id },
      data: { ...inbox, ...(attributionIsNew ? link : {}) },
    });
    return "recorded";
  }

  try {
    await prisma.emailReplyEvent.create({
      data: {
        userId: opts.userId,
        provider: opts.provider,
        providerAccountId: opts.providerAccountId,
        externalId: opts.externalId,
        messageHeaderId: opts.headers.messageHeaderId?.trim() || null,
        inReplyTo: opts.headers.inReplyTo?.trim() || null,
        references: opts.headers.references?.trim() || null,
        sender: opts.headers.sender?.trim() || sender,
        subject: opts.headers.subject?.trim() ? opts.headers.subject.trim().slice(0, 200) : null,
        receivedAt: opts.headers.receivedAt ?? new Date(),
        matched: false,
        unmatchedReason: hasOurToken ? "token_not_found" : "no_reference",
        ...inbox,
        ...link,
      },
    });
  } catch (err) {
    // A concurrent sync (cron + "Refresh" button) inserted the same message.
    if ((err as { code?: string })?.code !== "P2002") throw err;
  }
  return "recorded";
}

const HARD_BOUNCE =
  /address not found|does(n't| not) exist|no such user|user unknown|unknown user|mailbox (is )?unavailable|recipient address rejected|invalid recipient|undeliverable|5\.1\.1|5\.1\.0|5\.4\.1|5\.1\.10|550[ -]|couldn't be delivered|could not be delivered|wasn't delivered|was not delivered|delivery has failed|permanent(ly)? fail/i;
const TEMPORARY = /4\.\d\.\d|temporar|try again later|deferred|mailbox (is )?full|over quota|quota exceeded/i;

/**
 * The address(es) a bounce notice says failed. Prefers the machine-readable
 * DSN fields (Final-Recipient / Original-Recipient), then any address the
 * text mentions that is not the mailbox itself or a mailer-daemon.
 */
export function bouncedAddresses(text: string, mailboxSelf: string): string[] {
  const self = mailboxSelf.toLowerCase();
  const dsn = Array.from(text.matchAll(/(?:final|original)-recipient:\s*(?:rfc822;)?\s*<?([^\s<>;]+@[^\s<>;]+)>?/gi), (m) => m[1]);
  const pool = dsn.length > 0 ? dsn : Array.from(text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g), (m) => m[0]);
  const out = new Set<string>();
  for (const raw of pool) {
    const e = raw.toLowerCase().replace(/[.,;:]+$/, "");
    if (e === self || /^(mailer-daemon|postmaster|noreply|no-reply)@/.test(e) || /googlemail\.com$|google\.com$/.test(e)) continue;
    out.add(e);
  }
  return Array.from(out);
}

/**
 * Act on a bounce notice: for each failed address this user actually emailed,
 * add it to the suppression list and stop its follow-ups. Temporary failures
 * (mailbox full, try again later) are left alone.
 */
export async function handleBounceNotice(userId: string, mailboxSelf: string, text: string): Promise<number> {
  if (!HARD_BOUNCE.test(text) || (TEMPORARY.test(text) && !/5\.\d\.\d/.test(text))) return 0;
  const addresses = bouncedAddresses(text, mailboxSelf);
  if (addresses.length === 0) return 0;
  const recipients = await prisma.campaignRecipient.findMany({
    where: { recipient: { in: addresses, mode: "insensitive" }, campaign: { userId }, sentAt: { not: null } },
    select: { id: true, recipient: true, followUpStoppedAt: true, campaignId: true, smtpAccountId: true },
  });
  if (recipients.length === 0) return 0;
  // Record the bounce (one per recipient; the dedupe key makes re-scans safe)
  // so the Bounces page and the per-mailbox bounce guard see it.
  const code = text.match(/\b5\.\d{1,2}\.\d{1,2}\b/)?.[0] ?? text.match(/\b55\d\b/)?.[0] ?? null;
  await prisma.bounceEvent.createMany({
    data: recipients.map((r) => ({
      userId,
      campaignId: r.campaignId,
      recipientId: r.id,
      provider: "smtp",
      mailboxId: r.smtpAccountId,
      kind: "hard",
      code,
      source: "bounce_notice",
      dedupeKey: "bounce_notice",
    })),
    skipDuplicates: true,
  });
  const emails = Array.from(new Set(recipients.map((r) => r.recipient.toLowerCase())));
  for (const email of emails) {
    await prisma.suppression.upsert({
      where: { userId_email: { userId, email } },
      update: {},
      create: { userId, email, reason: "Bounced: address does not exist" },
    });
  }
  const { stopRecipientFollowUps } = await import("@/lib/followups/service");
  for (const r of recipients) {
    if (!r.followUpStoppedAt) await stopRecipientFollowUps(r.id, "bounced");
  }
  return emails.length;
}

/** DMARC aggregate/forensic reports (Google, Yahoo, Microsoft, GoDaddy …). */
export function isDmarcReport(sender: string, subject: string | null | undefined): boolean {
  if (/dmarc/i.test(sender)) return true;
  return /^(\[preview\]\s*)?report\s+domain:/i.test((subject ?? "").trim());
}

/** First lines of the reply itself, without the quoted history. */
export function replySnippet(text: string): string {
  return stripQuotedReply(text).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Cut the quoted original ("On … wrote:", "-----Original Message-----", "> …"). */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(t)) break;
    if (/^_{8,}$/.test(t)) break;
    if (/^on\b.{0,200}\bwrote:\s*$/i.test(t)) break;
    // "On Mon, ... <x@y.com>" wraps onto the next line before "wrote:".
    if (/^on\b/i.test(t) && /^.{0,120}wrote:\s*$/i.test((lines[i + 1] ?? "").trim())) break;
    if (/^from:\s.+/i.test(t) && /^(sent|date):\s/i.test((lines[i + 1] ?? "").trim())) break;
    if (t.startsWith(">")) break;
    out.push(line);
  }
  const trimmed = out.join("\n").trim();
  return trimmed || text.trim();
}

/** Turn a raw RFC 822 message into inbox text with mailparser. */
export async function parseInboxBody(source: Buffer | string): Promise<InboxBody> {
  const { simpleParser } = await import("mailparser");
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextLinks: true });
  const text = (parsed.text ?? "").trim();
  return { fromName: parsed.from?.value?.[0]?.name?.trim() || null, text };
}

// ---------------------------------------------------------------------------
// Gmail path
// ---------------------------------------------------------------------------

export async function syncGmailAccount(
  account: DecryptedAccount & { scopes: string[] },
  checkpoint: SyncCheckpointState,
  ownMailboxes?: Set<string>,
): Promise<MailboxSyncResult> {
  if (!account.scopes?.includes(GMAIL_READ_SCOPE)) {
    return { ok: false, error: "Gmail read scope not granted — reconnect this account", unavailable: true };
  }
  if (!account.refreshToken) {
    return { ok: false, error: "Gmail account has no refresh token — reconnect it", unavailable: true };
  }

  const { client } = await getAuthorizedOAuthClient(account);
  const gmail = (await import("googleapis")).google.gmail({ version: "v1", auth: client });

  const sinceDate = checkpoint.lastSyncedAt ?? new Date(Date.now() - env.REPLY_BACKFILL_DAYS * 86_400_000);
  const sinceStr = dayString(sinceDate);
  const cursor = decodeCursor(checkpoint.lastCursor);
  const pageToken = cursor.d === sinceStr ? cursor.t : undefined;

  const list = await gmail.users.messages.list({
    userId: "me",
    q: `in:inbox after:${sinceStr}`,
    maxResults: MAX_GMAIL_PER_PASS,
    pageToken: pageToken ?? undefined,
  });

  const messages = list.data.messages ?? [];
  let scanned = 0;
  const upTo = sinceDate;

  for (const msg of messages) {
    if (!msg.id) continue;
    const full = await gmail.users.messages.get({
      userId: "me",
      id: msg.id,
      format: "metadata",
      metadataHeaders: [...INBOUND_HEADER_NAMES],
    });
    const headers = (full.data.payload?.headers ?? []) as Array<{ name?: string; value?: string }>;
    const map: Record<string, string> = {};
    for (const h of headers) {
      if (h.name && h.value !== undefined) map[h.name.toLowerCase()] = h.value;
    }
    const receivedAt = new Date(Number(full.data.internalDate) || Date.now());
    const inbound = inboundHeadersFrom((n) => map[n] ?? null, receivedAt, map["from"] ?? null);
    if (receivedAt > upTo) upTo.setTime(receivedAt.getTime());
    await ingestInboundMessage({
      userId: account.userId,
      provider: "gmail",
      providerAccountId: account.id,
      externalId: msg.id,
      mailboxSelfEmail: account.googleEmail,
      headers: inbound,
      ownMailboxes,
      loadBody: async () => {
        const raw = await gmail.users.messages.get({ userId: "me", id: msg.id!, format: "raw" });
        if (!raw.data.raw) return null;
        return parseInboxBody(Buffer.from(raw.data.raw, "base64url"));
      },
    });
    scanned++;
  }

  const nextToken = list.data.nextPageToken ?? null;
  return {
    ok: true,
    scanned,
    nextCursor: nextToken ? encodeCursor(sinceStr, nextToken) : null,
    lastUid: null,
  };
}

// ---------------------------------------------------------------------------
// IMAP path
// ---------------------------------------------------------------------------

interface ImapItem {
  uid: number;
  headers: InboundReplyHeaders;
}

type ImapAccountRow = {
  id: string;
  email: string;
  userId: string;
  host?: string;
  imapHost: string | null;
  imapPort: number;
  imapSecurity: string;
  imapUsernameEncrypted: string | null;
  imapPasswordEncrypted: string | null;
  usernameEncrypted: string;
  passwordEncrypted: string;
};

/**
 * IMAP settings for reading a mailbox's inbox. A mailbox with no IMAP saved
 * but sending through Gmail or Microsoft 365 SMTP uses that provider's IMAP
 * server with the same login (a Gmail app password works for both).
 */
export function inboxImapConfig(account: ImapAccountRow) {
  const saved = imapConfigFor(account);
  if (saved) return saved;
  const smtpHost = (account.host ?? "").trim().toLowerCase();
  const host =
    smtpHost === "smtp.gmail.com" || smtpHost === "smtp.googlemail.com"
      ? "imap.gmail.com"
      : smtpHost === "smtp.office365.com" || smtpHost === "smtp-mail.outlook.com"
        ? "outlook.office365.com"
        : null;
  if (!host) return null;
  return imapConfigFor({ ...account, imapHost: host, imapPort: 993, imapSecurity: "ssl" });
}

export async function syncImapAccount(
  account: ImapAccountRow,
  checkpoint: SyncCheckpointState,
  ownMailboxes?: Set<string>,
  folder: "inbox" | "spam" = "inbox",
): Promise<MailboxSyncResult> {
  const config = inboxImapConfig(account);
  if (!config) {
    return { ok: false, error: "No IMAP configuration for this mailbox", unavailable: true };
  }

  const build = (cfg: NonNullable<typeof config>) =>
    new ImapFlow({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.security === "ssl",
      requireTLS: cfg.security === "starttls",
      tls: cfg.security === "none" ? { rejectUnauthorized: false } : { rejectUnauthorized: true },
      logger: false,
      socketTimeout: 60_000,
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      auth: { user: cfg.username, pass: cfg.password },
    } as ConstructorParameters<typeof ImapFlow>[0]);

  let client = build(config);
  try {
    await client.connect();
  } catch (err) {
    // Saved IMAP settings went stale (e.g. an old warm-up app password) while
    // the SMTP login still works: retry with the provider's IMAP server and
    // the SMTP login, which Gmail / Microsoft 365 accept for both.
    const fallback = account.imapHost?.trim()
      ? inboxImapConfig({ ...account, imapHost: null, imapUsernameEncrypted: null, imapPasswordEncrypted: null })
      : null;
    if (!fallback) throw err;
    await client.close?.();
    client = build(fallback);
    await client.connect();
  }

  try {
    let path = "INBOX";
    if (folder === "spam") {
      // Gmail: "[Gmail]/Spam"; others: "Junk". Found by its special-use flag.
      const boxes = await client.list();
      const junk = boxes.find((b) => b.specialUse === "\\Junk") ??
        boxes.find((b) => /^(\[gmail\]\/)?(spam|junk( e-?mail)?)$/i.test(b.path));
      if (!junk) return { ok: true, scanned: 0, nextCursor: null, lastUid: checkpoint.lastUid ?? null };
      path = junk.path;
    }
    const mailbox = await client.mailboxOpen(path);

    const sinceMs = checkpoint.lastSyncedAt
      ? checkpoint.lastSyncedAt.getTime() - 86_400_000 // overlap a day; dedupe prevents double-count
      : Date.now() - env.REPLY_BACKFILL_DAYS * 86_400_000;
    const since = new Date(sinceMs);

    let uids = await client.search({ since }) as number[];
    uids = uids.filter((u) => u > (checkpoint.lastUid ?? 0)).sort((a, b) => a - b);
    // More than one pass of mail: keep the window start so the next pass
    // resumes from lastUid instead of skipping what this pass left.
    const more = uids.length > MAX_IMAP_PER_PASS;
    uids = uids.slice(0, MAX_IMAP_PER_PASS);

    const items: ImapItem[] = [];
    if (uids.length > 0) {
      for await (const item of client.fetch(
        { uid: uids as any },
        {
          uid: true,
          envelope: true,
          headers: [...INBOUND_HEADER_NAMES.map((h) => h.toLowerCase())] as any,
        },
      )) {
        const headers = (item.headers ?? {}) as Record<string, unknown>;
        const envelope = item.envelope as
          | { from?: Array<{ address?: string }>; date?: Date; subject?: string; messageId?: string }
          | undefined;
        const fromHeader = Array.isArray(headers.from) ? headers.from[0] : headers.from;
        const rawFrom = typeof fromHeader === "string" ? fromHeader : null;
        const envelopeFrom = envelope?.from?.[0]?.address ?? null;
        const built = inboundHeadersFrom(
          (name) => fromHeaderValue(headers, name),
          envelope?.date ?? null,
          rawFrom,
        );
        items.push({
          uid: item.uid,
          headers: {
            ...built,
            // The envelope's Message-ID / From are authoritative fallbacks.
            messageHeaderId: built.messageHeaderId ?? envelope?.messageId ?? null,
            sender: envelopeFrom ?? built.sender ?? null,
            subject: built.subject ?? envelope?.subject ?? null,
          },
        });
      }
    }

    let maxUid = checkpoint.lastUid ?? 0;
    for (const item of items) {
      await ingestInboundMessage({
        userId: account.userId,
        provider: "imap",
        providerAccountId: account.id,
        externalId:
          item.headers.messageHeaderId?.trim() ||
          (folder === "spam" ? `imap:${account.id}:spam:${item.uid}` : `imap:${account.id}:${item.uid}`),
        mailboxSelfEmail: account.email,
        headers: item.headers,
        ownMailboxes,
        folder,
        loadBody: async () => {
          // Cap the download: attachments are never needed for the text.
          const msg = await client.fetchOne(
            String(item.uid),
            { source: { maxLength: 300_000 } } as any,
            { uid: true },
          );
          const source = msg ? (msg as { source?: Buffer }).source : undefined;
          return source ? parseInboxBody(source) : null;
        },
      });
      if (item.uid > maxUid) maxUid = item.uid;
    }

    return { ok: true, scanned: items.length, nextCursor: null, lastUid: maxUid, more };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

function fromHeaderValue(headers: Record<string, unknown>, name: string): string | null {
  const v = headers[name];
  if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : null;
  return typeof v === "string" ? v : null;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function writeCheckpoint(
  userId: string,
  provider: ReplyProvider,
  providerAccountId: string,
  result: MailboxSyncResult,
  meta: { nextCursor?: string | null; lastUid?: number | null; windowStart?: Date },
): Promise<void> {
  const now = new Date();
  if (result.ok) {
    // A pass that left mail behind keeps its window start (see syncImapAccount).
    const holdWindow = result.more === true;
    await prisma.mailboxSyncCheckpoint.upsert({
      where: { provider_providerAccountId: { provider, providerAccountId } },
      create: {
        userId,
        provider,
        providerAccountId,
        syncState: "ok",
        lastSyncedAt: holdWindow ? meta.windowStart ?? now : now,
        lastCursor: meta.nextCursor ?? null,
        lastUid: meta.lastUid ?? null,
      },
      update: {
        syncState: "ok",
        ...(holdWindow ? {} : { lastSyncedAt: now }),
        lastError: null,
        lastErrorAt: null,
        lastCursor: meta.nextCursor ?? null,
        lastUid: meta.lastUid ?? null,
      },
    });
  } else {
    await prisma.mailboxSyncCheckpoint.upsert({
      where: { provider_providerAccountId: { provider, providerAccountId } },
      create: {
        userId,
        provider,
        providerAccountId,
        syncState: result.unavailable ? "unavailable" : "error",
        lastError: result.error,
        lastErrorAt: now,
      },
      update: {
        syncState: result.unavailable ? "unavailable" : "error",
        lastError: result.error,
        lastErrorAt: now,
      },
    });
  }
}

export interface SyncSummary {
  gmail: { processed: number; failed: number; unavailable: number };
  imap: { processed: number; failed: number; unavailable: number };
}

/** Every connected mailbox address, lower-cased: mail between them is warm-up. */
async function loadOwnMailboxes(): Promise<Set<string>> {
  const [smtp, google, microsoft] = await Promise.all([
    prisma.smtpAccount.findMany({ select: { email: true } }),
    prisma.googleAccount.findMany({ select: { googleEmail: true } }),
    prisma.microsoftAccount.findMany({ select: { microsoftEmail: true } }),
  ]);
  return new Set(
    [
      ...smtp.map((r) => r.email),
      ...google.map((r) => r.googleEmail),
      ...microsoft.map((r) => r.microsoftEmail),
    ].map((e) => e.trim().toLowerCase()),
  );
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const run = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

/**
 * One full pass over every reply-capable mailbox, or only `userId`'s when
 * given (the inbox "Refresh" button). Mailboxes run 4 at a time. Never throws.
 */
export async function syncRepliesOnce(opts: { userId?: string } = {}): Promise<SyncSummary> {
  const summary: SyncSummary = {
    gmail: { processed: 0, failed: 0, unavailable: 0 },
    imap: { processed: 0, failed: 0, unavailable: 0 },
  };
  const scope = opts.userId ? { userId: opts.userId } : {};

  const [googleRows, smtpRows, ownMailboxes] = await Promise.all([
    prisma.googleAccount.findMany({ where: { ...scope, refreshTokenEncrypted: { not: null } } }),
    prisma.smtpAccount.findMany({ where: scope }),
    loadOwnMailboxes(),
  ]);

  const checkpoints = await prisma.mailboxSyncCheckpoint.findMany({ where: scope });
  const cpByKey = new Map(
    checkpoints.map((c) => [`${c.provider}:${c.providerAccountId}`, c] as const),
  );

  await eachLimited(googleRows, 4, async (row) => {
    const account = decryptAccount(row);
    const cp = cpByKey.get(`gmail:${row.id}`);
    const result = await safeSync(() =>
      syncGmailAccount(
        { ...account, scopes: row.scopes },
        { lastSyncedAt: cp?.lastSyncedAt ?? null, lastCursor: cp?.lastCursor ?? null, lastUid: null },
        ownMailboxes,
      ),
    );
    await writeCheckpoint(row.userId, "gmail", row.id, result, {
      nextCursor: result.ok ? result.nextCursor : undefined,
      lastUid: result.ok ? result.lastUid : undefined,
    });
    if (result.ok) summary.gmail.processed++;
    else if (result.unavailable) summary.gmail.unavailable++;
    else summary.gmail.failed++;
  });

  await eachLimited(smtpRows, 4, async (row) => {
    if (!inboxImapConfigured(row)) {
      summary.imap.unavailable++;
      return;
    }
    const cp = cpByKey.get(`imap:${row.id}`);
    const windowStart = new Date(
      cp?.lastSyncedAt ? cp.lastSyncedAt.getTime() : Date.now() - env.REPLY_BACKFILL_DAYS * 86_400_000,
    );
    const result = await safeSync(() =>
      syncImapAccount(
        row,
        { lastSyncedAt: cp?.lastSyncedAt ?? null, lastCursor: null, lastUid: cp?.lastUid ?? null },
        ownMailboxes,
      ),
    );
    await writeCheckpoint(row.userId, "imap", row.id, result, {
      nextCursor: null,
      lastUid: result.ok ? result.lastUid : undefined,
      windowStart,
    });
    if (result.ok) summary.imap.processed++;
    else if (result.unavailable) summary.imap.unavailable++;
    else summary.imap.failed++;

    // Spam folder: its own UID space, so its own checkpoint ("imap-spam").
    const spamCp = cpByKey.get(`imap-spam:${row.id}`);
    const spamStart = new Date(
      spamCp?.lastSyncedAt ? spamCp.lastSyncedAt.getTime() : Date.now() - env.REPLY_BACKFILL_DAYS * 86_400_000,
    );
    const spam = await safeSync(() =>
      syncImapAccount(
        row,
        { lastSyncedAt: spamCp?.lastSyncedAt ?? null, lastCursor: null, lastUid: spamCp?.lastUid ?? null },
        ownMailboxes,
        "spam",
      ),
    );
    await writeCheckpoint(row.userId, "imap-spam" as ReplyProvider, row.id, spam, {
      nextCursor: null,
      lastUid: spam.ok ? spam.lastUid : undefined,
      windowStart: spamStart,
    });
  });

  return summary;
}

/** True when the mailbox has IMAP saved or a known provider fallback. */
function inboxImapConfigured(row: ImapAccountRow): boolean {
  if (row.imapHost?.trim()) return true;
  const h = (row.host ?? "").trim().toLowerCase();
  return ["smtp.gmail.com", "smtp.googlemail.com", "smtp.office365.com", "smtp-mail.outlook.com"].includes(h);
}

/**
 * Re-read the last `days` of every mailbox `userId` owns. Existing reply rows
 * get their body and lead attribution filled in; new ones are added. The next
 * sync passes do the work, resuming by UID until the window is covered.
 */
export async function rescanInboxes(userId: string, days: number): Promise<number> {
  const accounts = await prisma.smtpAccount.findMany({ where: { userId }, select: { id: true } });
  const since = new Date(Date.now() - days * 86_400_000);
  for (const a of accounts) {
    for (const provider of ["imap", "imap-spam"]) {
      await prisma.mailboxSyncCheckpoint.upsert({
        where: { provider_providerAccountId: { provider, providerAccountId: a.id } },
        create: { userId, provider, providerAccountId: a.id, lastSyncedAt: since, lastUid: 0 },
        update: { lastSyncedAt: since, lastUid: 0 },
      });
    }
  }
  return accounts.length;
}

/** Bounded retention: purge detailed event rows older than TRACKING_RETENTION_DAYS. */
export async function cleanupTrackingEvents(): Promise<number> {
  const cutoff = new Date(Date.now() - env.TRACKING_RETENTION_DAYS * 86_400_000);
  const [opens, clicks, replies, bounces] = await Promise.all([
    prisma.emailOpenEvent.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.emailClickEvent.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.emailReplyEvent.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.bounceEvent.deleteMany({ where: { at: { lt: cutoff } } }),
  ]);
  return opens.count + clicks.count + replies.count + bounces.count;
}

async function safeSync(fn: () => Promise<MailboxSyncResult>): Promise<MailboxSyncResult> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    // Server logs only (never stored or sent to a browser). imapflow puts the
    // server's own reply in responseText, e.g. Gmail's "[ALERT] ..." reason.
    const detail = (err as { responseText?: string; serverResponseCode?: string }) ?? {};
    console.error(
      "[reply-worker] mailbox sync failed:",
      message.slice(0, 200),
      detail.serverResponseCode ?? "",
      (detail.responseText ?? "").slice(0, 300),
    );
    // Never surface provider text into a stored field that could be echoed to
    // a browser (credentials can leak through IMAP/OAuth error strings) — keep
    // only the error kind.
    const kind = /auth|credential|login|invalid_grant|oauth/i.test(message)
      ? "authentication error"
      : /timed? ?out|timeout|econn/i.test(message)
        ? "connection error"
        : /rate|quota|limit/i.test(message)
          ? "rate limited"
          : "sync error";
    return { ok: false, error: kind, unavailable: /scope|not granted|no refresh|no IMAP config/i.test(message) };
  }
}

/** The run loop — dedicated process, resilient to any single mailbox failing. */
export async function runReplyWorker(): Promise<void> {
  if (!env.REPLY_SYNC_ENABLED) {
    console.log("[reply-worker] disabled via REPLY_SYNC_ENABLED — exiting");
    return;
  }
  console.log("[reply-worker] starting — polling every %ds", env.REPLY_SYNC_INTERVAL_SECONDS);
  let ticks = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const summary = await syncRepliesOnce();
      ticks++;
      console.log(
        `[reply-worker] tick ${ticks}: gmail ok=${summary.gmail.processed} err=${summary.gmail.failed} n/a=${summary.gmail.unavailable}; imap ok=${summary.imap.processed} err=${summary.imap.failed} n/a=${summary.imap.unavailable}`,
      );
      if (ticks % 20 === 0) {
        const purged = await cleanupTrackingEvents().catch(() => 0);
        if (purged > 0) console.log(`[reply-worker] retention: purged ${purged} expired event row(s)`);
      }
    } catch (err) {
      console.error(
        "[reply-worker] tick failed (continuing)",
        err instanceof Error ? err.message : "unknown error",
      );
    }
    await sleep(env.REPLY_SYNC_INTERVAL_SECONDS * 1000);
  }
}