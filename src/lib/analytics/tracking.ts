/**
 * Open-tracking primitives — pure, testable, no I/O.
 *
 * SAFETY PROPERTIES:
 *  - tracking ids are 192-bit random base64url tokens, never sequential and
 *    never derived from an email address, so a tracking URL leaks no identity
 *    and cannot be guessed.
 *  - the Message-ID domain part is taken from the SENDING mailbox so replies
 *    echo a domain the mailbox actually owns.
 *  - header scanning tolerates folded/quoted-printable-wrapped RFC 5322 header
 *    values (clients wrap long Message-IDs), and only matches tokens that are
 *    at least 20 chars long — a warm-up or third-party `leo-*` header can
 *    never collide with a real tracking token.
 */

import { randomBytes } from "node:crypto";

export const TRACKING_ID_PREFIX = "leo-";

/** A new unguessable tracking token (~32 base64url chars, 192 bits). */
export function generateTrackingId(): string {
  return randomBytes(24).toString("base64url");
}

function messageIdDomain(fromEmail: string): string {
  const at = fromEmail.lastIndexOf("@");
  const domain = at >= 0 ? fromEmail.slice(at + 1).trim() : "";
  return domain || "localhost";
}

/**
 * Our RFC 5322 Message-ID for a tracking id and sending mailbox, e.g.
 * `<leo-Kx9…wF@sub.contoso.example>`. The token round-trips through replies:
 * a client's In-Reply-To/References will contain this exact string.
 */
export function trackingMessageId(trackingId: string, fromEmail: string): string {
  return `<${TRACKING_ID_PREFIX}${trackingId}@${messageIdDomain(fromEmail)}>`;
}

/**
 * Our RFC 5322 Message-ID for a FOLLOW-UP step, e.g.
 * `<leo-Kx9…wF.f2@sub.contoso.example>`.
 *
 * The `.<step>` suffix is placed AFTER the tracking token so the token regex
 * above still extracts the exact `trackingId` (it stops at `.`), meaning reply
 * attribution keeps working unchanged. `extractFollowUpStep` reads the suffix
 * back when present.
 */
export function followUpMessageId(
  trackingId: string,
  stepNumber: number,
  fromEmail: string,
): string {
  return `<${TRACKING_ID_PREFIX}${trackingId}.f${stepNumber}@${messageIdDomain(fromEmail)}>`;
}

const FOLLOWUP_STEP_RE = /leo-[A-Za-z0-9_-]{20,}\.f(\d+)@/;

/** Step number embedded in a follow-up Message-ID, or null for the initial email. */
export function extractFollowUpStep(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = value
    .replace(/=\r\n/g, "")
    .replace(/=\n/g, "")
    .replace(/\r\n[ \t]/g, " ")
    .replace(/\n[ \t]/g, " ");
  const match = normalized.match(FOLLOWUP_STEP_RE);
  if (!match) return null;
  const step = Number(match[1]);
  return Number.isInteger(step) && step > 0 ? step : null;
}

const TOKEN_RE = /leo-([A-Za-z0-9_-]{20,})/g;

/**
 * Every tracking token mentioned in an In-Reply-To / References header value.
 * Folding (CRLF + whitespace) and quoted-printable soft breaks (`=\r\n`) are
 * normalised first because long header values get wrapped in transit.
 */
export function extractTrackingTokens(value: string | null | undefined): string[] {
  if (!value) return [];
  const normalized = value
    .replace(/=\r\n/g, "")
    .replace(/=\n/g, "")
    .replace(/\r\n[ \t]/g, " ")
    .replace(/\n[ \t]/g, " ");
  const out: string[] = [];
  for (const match of Array.from(normalized.matchAll(TOKEN_RE))) out.push(match[1]);
  return out;
}

/** True when a header value references at least one of our tracking tokens. */
export function referencesTrackingToken(value: string | null | undefined): boolean {
  return extractTrackingTokens(value).length > 0;
}

/** UA classification — human | automated | unknown. */
export type OpenKind = "human" | "automated" | "unknown";

/**
 * Deliberately conservative scanner/bot heuristic. Only clear-cut non-human
 * clients are "automated": headless browsers, HTTP libraries, link checkers,
 * uptime monitors, social scrapers. A normal mail client / webmail renderer
 * is "human". No User-Agent at all (image proxies, privacy proxies, strict
 * clients) is "unknown" — it is recorded, never claimed as a human read.
 *
 * This is documented as heuristic: it is NOT proof of human engagement.
 */
const AUTOMATED_UA = [
  /bot/i,
  /crawl/i,
  /spider/i,
  /slurp/i,
  /headless/i,
  /phantomjs/i,
  /puppeteer/i,
  /playwright/i,
  /selenium/i,
  /axios/i,
  /node-fetch/i,
  /(^|\s)curl\//i,
  /(^|\s)wget/i,
  /python-requests/i,
  /go-http-client/i,
  /okhttp/i,
  /apache-httpclient/i,
  /java\//i,
  /hurl/i,
  /httpie/i,
  /monitor/i,
  /uptime/i,
  /pingdom/i,
  /statuscake/i,
  /site24x7/i,
  /newrelic/i,
  /linkcheck/i,
  /netcraft/i,
  /facebookexternalhit/i,
  /whatsapp/i,
  /telegrambot/i,
  /slackbot/i,
  /discordbot/i,
  /twitterbot/i,
  /linkedinbot/i,
  /pinterestbot/i,
  /google-inspectiontool/i,
  /bingpreview/i,
  /yandex.*bot/i,
  /duckduckbot/i,
  /semrush/i,
  /ahrefs/i,
  /majestic/i,
  /scanner/i,
  /nmap/i,
  /masscan/i,
  /zgrab/i,
];

export function classifyOpenRequest(userAgent: string | null | undefined): OpenKind {
  const ua = (userAgent ?? "").trim();
  if (ua === "") return "unknown";
  if (AUTOMATED_UA.some((re) => re.test(ua))) return "automated";
  return "human";
}