// Builds RFC-2822 messages and encodes them for the Gmail API. No secrets here.

export interface MailMessage {
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  body: string;
  unsubscribeUrl: string | null;
  signatureHtml?: string | null;
  /**
   * Open-tracking pixel URL. When set, a 1x1 tracking pixel is appended to the
   * HTML part ONLY — the plain-text part stays untouched, so plain-text
   * clients and plain-text sends are never broken or tracked.
   */
  trackingUrl?: string | null;
  /**
   * Our own RFC 5322 Message-ID (e.g. `<leo-<trackingId>@mailbox-domain>`),
   * used to correlate inbound replies via In-Reply-To/References headers.
   * When absent the provider assigns its own Message-ID exactly as before.
   */
  messageId?: string | null;
  /**
   * Threading headers for FOLLOW-UP sends. When present, `In-Reply-To` and
   * `References` are emitted so the follow-up appears in the same conversation
   * as the preceding message. Absent for initial sends, so those messages are
   * byte-identical to before this feature.
   */
  inReplyTo?: string | null;
  references?: string | null;
  /**
   * Gmail thread id to post the message into (Gmail API `threadId`). Ignored by
   * SMTP/Graph, which thread via In-Reply-To/References instead.
   */
  threadId?: string | null;
  /**
   * Optional LINK-tracking rewriter. When provided, every absolute http(s)
   * link in the HTML part — existing `<a href>` anchors and bare URLs — is
   * passed through it and replaced with the returned redirect URL. When absent
   * (or null) the HTML is byte-identical to before this feature, and the
   * plain-text part is NEVER rewritten either way.
   */
  linkRewriter?: ((url: string) => string) | null;
}

/**
 * RFC 2047-encode non-ASCII header values (subject, display name).
 *
 * CR and LF are neutralised BEFORE encoding. Without this, a value containing
 * "\r\n" would be emitted verbatim by the ASCII fast-path below, splitting one
 * header into two or more -- e.g. a sender name could smuggle in a "Bcc:" header
 * and mail every recipient a copy. RFC 5322 forbids bare CR/LF in a header
 * field, so collapsing them to a space loses no legitimate input: display names
 * and subjects are single-line values by definition.
 */
export function encodeHeaderValue(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, "\x20").trim();
  if (/[^\x00-\x7F]/.test(singleLine)) {
    return `=?UTF-8?B?${Buffer.from(singleLine, "utf8").toString("base64")}?=`;
  }
  return singleLine;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

/** Crude HTML → plain text so plain-text clients still see the signature. */
export function stripHtmlToText(html: string): string {
  let s = html.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/p>/gi, "\n\n");
  s = s.replace(/<\/div>/gi, "\n");
  s = s.replace(/<\/tr>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Append an account signature to a final email body. This is the ONE shared
 * injection point every sending provider passes through (Gmail, Outlook, SMTP).
 *
 * - `enabled === false`, or no signature provided → body returned unchanged.
 * - The body already containing the exact signature → returned unchanged, so a
 *   template that embeds the same signature can never cause a duplicate, and
 *   retries always produce the same final body.
 * - Otherwise the signature is appended after `<br>` spacing (the historical
 *   separator this app has always used between body and signature).
 */
export function appendEmailSignature(opts: {
  html: string;
  signatureHtml: string | null;
  enabled?: boolean;
}): string {
  const sig = opts.signatureHtml?.trim();
  const enabled = opts.enabled ?? Boolean(sig);
  if (!enabled || !sig) return opts.html;
  if (opts.html.includes(sig)) return opts.html;
  return `${opts.html}<br>${sig}`;
}

// Must match CLICK_URL_MARKER in src/lib/analytics/clicks.ts. Kept as a local
// literal so message.ts stays pure (importing clicks.ts would pull Prisma into
// every plain message build/test).
const TRACKED_LINK_MARKER = "/api/tracking/click/";

const ANCHOR_RE = /<a\b[\s\S]*?<\/a>/gi;
const BARE_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Rewrites a single `<a …>` open tag's href when it is an untracked http(s) URL. */
function rewriteAnchor(anchor: string, rewrite: (url: string) => string): string {
  return anchor.replace(
    /href\s*=\s*("([^"]*)"|'([^']*)')/i,
    (full: string, _all: string, dq: string | undefined, sq: string | undefined) => {
      const raw = dq ?? sq ?? "";
      const real = decodeEntities(raw);
      if (!/^https?:\/\//i.test(real)) return full;
      if (real.includes(TRACKED_LINK_MARKER)) return full;
      return `href="${escapeAttr(rewrite(real))}"`;
    },
  );
}

/** Linkifies bare http(s) URLs in a stretch of HTML text, trimming sentence punctuation. */
function linkifyText(text: string, rewrite: (url: string) => string): string {
  return text.replace(BARE_URL_RE, (match) => {
    let url = match;
    let trailing = "";
    const punct = url.match(/[.,;:!?]+$/);
    if (punct) {
      trailing = punct[0];
      url = url.slice(0, -punct[0].length);
    }
    // Drop unmatched trailing ")" — the URL is more likely inside a parenthetical.
    while (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      trailing = `)${trailing}`;
      url = url.slice(0, -1);
    }
    const real = decodeEntities(url);
    if (!/^https?:\/\//i.test(real)) return match;
    return `<a href="${escapeAttr(rewrite(real))}" style="color:inherit">${url}</a>${trailing}`;
  });
}

/**
 * Applies link tracking to a fully-built HTML body. Anchors are protected
 * first (so their text or href is never re-linkified / nested), bare URLs are
 * linkified only in text runs outside tags, then anchors are restored with
 * their href rewritten. Already-tracked links are left alone, so the function
 * is idempotent.
 */
export function applyLinkTracking(html: string, rewrite: (url: string) => string): string {
  const anchors: string[] = [];
  const protectedHtml = html.replace(ANCHOR_RE, (m) => {
    anchors.push(m);
    return `\u0000LEOANCHOR${anchors.length - 1}\u0000`;
  });
  const linkified = protectedHtml
    .split(/(<[^>]*>)/)
    .map((segment) => (segment.startsWith("<") ? segment : linkifyText(segment, rewrite)))
    .join("");
  return linkified.replace(/\u0000LEOANCHOR(\d+)\u0000/g, (_, index: string) =>
    rewriteAnchor(anchors[Number(index)], rewrite),
  );
}

function plainBody(message: MailMessage): string {
  const text = message.body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const sig =
    message.signatureHtml && message.signatureHtml.trim() !== ""
      ? stripHtmlToText(message.signatureHtml)
      : "";
  if (!sig) return text;
  // Never duplicate the signature if the body already carries an identical copy.
  if (text.includes(sig)) return text;
  return `${text}\n\n${sig}`;
}

function htmlBody(message: MailMessage): string {
  const escaped = escapeHtml(message.body.replace(/\r\n/g, "\n").replace(/\r/g, "\n")).replace(
    /\n/g,
    "<br>",
  );
  const signed = appendEmailSignature({
    html: `<div>${escaped}</div>`,
    signatureHtml: message.signatureHtml ?? null,
  });
  // Link tracking — HTML part only, and only when a rewriter was supplied.
  // The plain-text part never passes through here, so it is never rewritten.
  const linked = message.linkRewriter ? applyLinkTracking(signed, message.linkRewriter) : signed;
  // Tracking pixel — HTML part only. 1x1 transparent, inline-styled so most
  // image-blocking clients still render it as a legit 1x1 image. Plain text
  // never sees this (plainBody does not call htmlBody).
  if (!message.trackingUrl) return linked;
  return `${linked}<img src="${message.trackingUrl}" width="1" height="1" alt="" style="border:0;display:block;width:1px;height:1px" />`;
}

/** Exported for Graph (Microsoft Outlook) sends. */
export { plainBody, htmlBody };

/** Converts a plain-text signature (from a template) into safe HTML. */
export function plainTextToHtml(value: string): string {
  return escapeHtml(value.replace(/\r\n/g, "\n").replace(/\r/g, "\n")).replace(/\n/g, "<br>");
}

/** Plain-text body (with stripped signature) used by buildMessageText. */
export function buildMessageText(msg: MailMessage): string {
  const headers: string[] = [];
  if (msg.fromName) {
    headers.push(`From: ${encodeHeaderValue(msg.fromName)} <${msg.fromEmail}>`);
  } else {
    headers.push(`From: ${msg.fromEmail}`);
  }
  headers.push(`To: <${msg.to}>`);
  headers.push(`Subject: ${encodeHeaderValue(msg.subject)}`);
  if (msg.messageId) {
    headers.push(`Message-ID: ${msg.messageId}`);
  }
  if (msg.inReplyTo) headers.push(`In-Reply-To: ${msg.inReplyTo}`);
  if (msg.references) headers.push(`References: ${msg.references}`);
  headers.push(`MIME-Version: 1.0`);
  headers.push(`Content-Type: text/plain; charset=UTF-8`);
  headers.push(`Content-Transfer-Encoding: 8bit`);
  if (msg.unsubscribeUrl) {
    headers.push(`List-Unsubscribe: <${msg.unsubscribeUrl}>`);
    headers.push(`List-Unsubscribe-Post: List-Unsubscribe=One-Click`);
  }
  headers.push("", plainBody(msg));
  return headers.join("\r\n");
}

/** Multipart/alternative message (text + HTML) — used when a signature exists. */
export function buildMessageHtml(msg: MailMessage): string {
  const boundary = `_sb_${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const headers: string[] = [];
  if (msg.fromName) {
    headers.push(`From: ${encodeHeaderValue(msg.fromName)} <${msg.fromEmail}>`);
  } else {
    headers.push(`From: ${msg.fromEmail}`);
  }
  headers.push(`To: <${msg.to}>`);
  headers.push(`Subject: ${encodeHeaderValue(msg.subject)}`);
  if (msg.messageId) {
    headers.push(`Message-ID: ${msg.messageId}`);
  }
  if (msg.inReplyTo) headers.push(`In-Reply-To: ${msg.inReplyTo}`);
  if (msg.references) headers.push(`References: ${msg.references}`);
  headers.push(`MIME-Version: 1.0`);
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  if (msg.unsubscribeUrl) {
    headers.push(`List-Unsubscribe: <${msg.unsubscribeUrl}>`);
    headers.push(`List-Unsubscribe-Post: List-Unsubscribe=One-Click`);
  }
  headers.push("");
  headers.push(`--${boundary}`);
  headers.push(`Content-Type: text/plain; charset=UTF-8`);
  headers.push(`Content-Transfer-Encoding: 8bit`);
  headers.push("");
  headers.push(plainBody(msg));
  headers.push(`--${boundary}`);
  headers.push(`Content-Type: text/html; charset=UTF-8`);
  headers.push(`Content-Transfer-Encoding: 8bit`);
  headers.push("");
  headers.push(htmlBody(msg));
  headers.push(`--${boundary}--`);
  return headers.join("\r\n");
}

/** base64url (websafe, no padding) as required by the Gmail API. */
export function toBase64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function buildRawMessage(msg: MailMessage): string {
  const withSignature = msg.signatureHtml && msg.signatureHtml.trim() !== "";
  return toBase64Url(withSignature ? buildMessageHtml(msg) : buildMessageText(msg));
}
