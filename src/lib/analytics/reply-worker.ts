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
 * the ONLY headers read; message bodies are never fetched or stored.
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
  | { ok: true; scanned: number; nextCursor: string | null; lastUid: number | null }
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
}): Promise<"recorded" | "skipped"> {
  const sender = normalizeEmail(opts.headers.sender);
  if (!sender) return "skipped";
  // Delivery notifications / self-sent copies are not campaign replies.
  if (sender === normalizeEmail(opts.mailboxSelfEmail)) return "skipped";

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

// ---------------------------------------------------------------------------
// Gmail path
// ---------------------------------------------------------------------------

export async function syncGmailAccount(
  account: DecryptedAccount & { scopes: string[] },
  checkpoint: SyncCheckpointState,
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

export async function syncImapAccount(
  account: {
    id: string;
    email: string;
    userId: string;
    imapHost: string | null;
    imapPort: number;
    imapSecurity: string;
    imapUsernameEncrypted: string | null;
    imapPasswordEncrypted: string | null;
    usernameEncrypted: string;
    passwordEncrypted: string;
  },
  checkpoint: SyncCheckpointState,
): Promise<MailboxSyncResult> {
  const config = imapConfigFor(account);
  if (!config) {
    return { ok: false, error: "No IMAP configuration for this mailbox", unavailable: true };
  }

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.security === "ssl",
    requireTLS: config.security === "starttls",
    tls: config.security === "none" ? { rejectUnauthorized: false } : { rejectUnauthorized: true },
    logger: false,
    socketTimeout: 60_000,
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    auth: { user: config.username, pass: config.password },
  } as ConstructorParameters<typeof ImapFlow>[0]);

  try {
    await client.connect();
    const mailbox = await client.mailboxOpen("INBOX");

    const sinceMs = checkpoint.lastSyncedAt
      ? checkpoint.lastSyncedAt.getTime() - 86_400_000 // overlap a day; dedupe prevents double-count
      : Date.now() - env.REPLY_BACKFILL_DAYS * 86_400_000;
    const since = new Date(sinceMs);

    let uids = await client.search({ since }) as number[];
    uids = uids.filter((u) => u > (checkpoint.lastUid ?? 0));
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
        externalId: item.headers.messageHeaderId?.trim() || `imap:${account.id}:${item.uid}`,
        mailboxSelfEmail: account.email,
        headers: item.headers,
      });
      if (item.uid > maxUid) maxUid = item.uid;
    }

    return { ok: true, scanned: items.length, nextCursor: null, lastUid: maxUid };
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
  meta: { nextCursor?: string | null; lastUid?: number | null },
): Promise<void> {
  const now = new Date();
  if (result.ok) {
    await prisma.mailboxSyncCheckpoint.upsert({
      where: { provider_providerAccountId: { provider, providerAccountId } },
      create: {
        userId,
        provider,
        providerAccountId,
        syncState: "ok",
        lastSyncedAt: now,
        lastCursor: meta.nextCursor ?? null,
        lastUid: meta.lastUid ?? null,
      },
      update: {
        syncState: "ok",
        lastSyncedAt: now,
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

/** One full pass over every reply-capable mailbox. Never throws. */
export async function syncRepliesOnce(): Promise<SyncSummary> {
  const summary: SyncSummary = {
    gmail: { processed: 0, failed: 0, unavailable: 0 },
    imap: { processed: 0, failed: 0, unavailable: 0 },
  };

  const [googleRows, smtpRows] = await Promise.all([
    prisma.googleAccount.findMany({ where: { refreshTokenEncrypted: { not: null } } }),
    prisma.smtpAccount.findMany({ where: { imapHost: { not: null } } }),
  ]);

  const checkpoints = await prisma.mailboxSyncCheckpoint.findMany();
  const cpByKey = new Map(
    checkpoints.map((c) => [`${c.provider}:${c.providerAccountId}`, c] as const),
  );

  for (const row of googleRows) {
    const account = decryptAccount(row);
    const cp = cpByKey.get(`gmail:${row.id}`);
    const result = await safeSync(() =>
      syncGmailAccount(
        { ...account, scopes: row.scopes },
        { lastSyncedAt: cp?.lastSyncedAt ?? null, lastCursor: cp?.lastCursor ?? null, lastUid: null },
      ),
    );
    await writeCheckpoint(row.userId, "gmail", row.id, result, {
      nextCursor: result.ok ? result.nextCursor : undefined,
      lastUid: result.ok ? result.lastUid : undefined,
    });
    if (result.ok) summary.gmail.processed++;
    else if (result.unavailable) summary.gmail.unavailable++;
    else summary.gmail.failed++;
  }

  for (const row of smtpRows) {
    const cp = cpByKey.get(`imap:${row.id}`);
    const result = await safeSync(() =>
      syncImapAccount(row, {
        lastSyncedAt: cp?.lastSyncedAt ?? null,
        lastCursor: null,
        lastUid: cp?.lastUid ?? null,
      }),
    );
    await writeCheckpoint(row.userId, "imap", row.id, result, {
      nextCursor: null,
      lastUid: result.ok ? result.lastUid : undefined,
    });
    if (result.ok) summary.imap.processed++;
    else if (result.unavailable) summary.imap.unavailable++;
    else summary.imap.failed++;
  }

  return summary;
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