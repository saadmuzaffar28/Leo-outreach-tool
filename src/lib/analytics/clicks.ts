/**
 * Link/click tracking primitives and ingestion.
 *
 * DESIGN (matches the open-tracking module):
 *  - A click URL is built on the tracking host and carries the recipient's
 *    existing 192-bit `trackingId` plus the base64url destination and an HMAC
 *    signature over BOTH. The signature is what turns this into a redirect and
 *    not an open redirect: a third party cannot alter `u` without invalidating
 *    `s`, and cannot forge `s` without SESSION_SECRET.
 *  - Only http/https destinations are ever signed, followed or stored.
 *  - Ingestion reuses the SAME requester-burst dedupe policy as opens
 *    (OPEN_DEDUPE_WINDOW_SECONDS): a repeat from the same requester inside the
 *    window is not recorded. "UNIQUE clicks" = distinct recipients with >= 1
 *    row; "TOTAL clicks" = all rows. `kind` uses the same UA-only heuristic.
 *  - Nothing is recorded unless the master switch (LINK_TRACKING_ENABLED) AND
 *    the per-campaign opt-in (Campaign.trackingEnabled && linkTrackingEnabled)
 *    are both on. No email addresses, raw IPs or message content are stored.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";
import { classifyOpenRequest, type OpenKind } from "@/lib/analytics/tracking";
import { requesterHash } from "@/lib/analytics/opens";

/** Path fragment every injected click URL contains — used to make rewriting idempotent. */
export const CLICK_URL_MARKER = "/api/tracking/click/";

/** True when the global master switch allows link rewriting at all. */
export function linkTrackingMasterOn(): boolean {
  return env.LINK_TRACKING_ENABLED;
}

/**
 * True only when a URL may be rewritten / followed / stored: an absolute
 * http(s) URL. Everything else (mailto:, tel:, javascript:, data:, relative
 * links, fragments) is left untouched and can never be redirected to.
 */
export function isSafeDestination(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** HMAC(SESSION_SECRET, "click\n<trackingId>\n<destination>"), truncated to 192 bits. */
export function clickSignature(trackingId: string, destination: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`click\n${trackingId}\n${destination}`)
    .digest("base64url")
    .slice(0, 32);
}

/** Constant-time signature comparison. */
export function verifyClickSignature(
  trackingId: string,
  destination: string,
  signature: string,
): boolean {
  if (!trackingId || !destination || !signature) return false;
  const expected = clickSignature(trackingId, destination);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Step-aware signature for FOLLOW-UP sends. The step is folded into the HMAC so
 * a step cannot be forged by editing the URL. Kept separate from
 * `clickSignature` so every URL signed before follow-ups existed keeps
 * validating unchanged (initial sends stay byte-identical).
 */
export function clickSignatureForStep(
  trackingId: string,
  destination: string,
  step: number,
): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`click\n${trackingId}\n${step}\n${destination}`)
    .digest("base64url")
    .slice(0, 32);
}

/** Verifies a click signature for a given step (0 = initial, legacy scheme). */
export function verifyClickSignatureForStep(
  trackingId: string,
  destination: string,
  signature: string,
  step: number,
): boolean {
  if (step <= 0) return verifyClickSignature(trackingId, destination, signature);
  if (!trackingId || !destination || !signature) return false;
  const expected = clickSignatureForStep(trackingId, destination, step);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Builds the tracked redirect URL for one destination. `base` is the tracking
 * host (TRACKING_DOMAIN or APP_URL), already `https://host`.
 *
 * `step` (1..5) is added ONLY for follow-ups; the initial email (step 0/absent)
 * produces exactly the same URL as before this feature.
 */
export function buildClickUrl(
  base: string,
  trackingId: string,
  destination: string,
  step = 0,
): string {
  const u = Buffer.from(destination, "utf8").toString("base64url");
  const root = `${base.replace(/\/$/, "")}${CLICK_URL_MARKER}${trackingId}`;
  if (step > 0) {
    const s = clickSignatureForStep(trackingId, destination, step);
    return `${root}?u=${u}&s=${s}&st=${step}`;
  }
  const s = clickSignature(trackingId, destination);
  return `${root}?u=${u}&s=${s}`;
}

/** Decodes the `u` query parameter back to a destination, or null when malformed. */
export function decodeDestination(encoded: string | null | undefined): string | null {
  if (!encoded) return null;
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export interface RecordClickResult {
  /** true = a new EmailClickEvent was written. */
  recorded: boolean;
  kind: OpenKind;
}

/**
 * Ingests one click. Never throws for missing/invalid tokens — a failure to
 * record is silent so the redirect itself can never be broken by analytics.
 */
export async function recordClick(
  trackingId: string,
  destination: string,
  request: { userAgent?: string | null; ip?: string | null },
  step = 0,
): Promise<RecordClickResult> {
  if (!trackingId || !isSafeDestination(destination)) {
    return { recorded: false, kind: "unknown" };
  }

  const recipient = await prisma.campaignRecipient.findFirst({
    where: { trackingId },
    include: { campaign: true },
  });
  if (!recipient?.campaign) return { recorded: false, kind: "unknown" };
  const campaign = recipient.campaign;
  if (!linkTrackingMasterOn() || !campaign.linkTrackingEnabled) {
    return { recorded: false, kind: "unknown" };
  }

  const kind = classifyOpenRequest(request.userAgent);
  const hash = requesterHash(request.ip);
  const windowMs = env.OPEN_DEDUPE_WINDOW_SECONDS * 1000;
  const followUpStep = step > 0 ? step : null;

  if (windowMs > 0) {
    const last = await prisma.emailClickEvent.findFirst({
      where: { recipientId: recipient.id, destination, followUpStep },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, requesterHash: true },
    });
    if (last && last.requesterHash === hash && Date.now() - last.createdAt.getTime() < windowMs) {
      return { recorded: false, kind };
    }
  }

  const provider = campaign.googleAccountId
    ? "google"
    : campaign.microsoftAccountId
      ? "microsoft"
      : "smtp";
  const mailboxId =
    recipient.smtpAccountId ??
    campaign.smtpAccountId ??
    campaign.googleAccountId ??
    campaign.microsoftAccountId ??
    null;

  await prisma.emailClickEvent
    .create({
      data: {
        userId: campaign.userId,
        campaignId: campaign.id,
        recipientId: recipient.id,
        provider,
        mailboxId,
        destination,
        kind,
        requesterHash: hash,
        followUpStep,
      },
    })
    .catch(() => undefined);

  return { recorded: true, kind };
}
