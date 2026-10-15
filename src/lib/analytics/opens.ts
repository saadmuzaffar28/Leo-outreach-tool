/**
 * Open-event ingestion for the tracking pixel endpoint.
 *
 * DOCUMENTED DEDUPE POLICY (repeated requests):
 *  - Every request carrying a valid tracking token for a tracking-enabled
 *    campaign is examined.
 *  - A request is RECORDED as one EmailOpenEvent unless it is a repeat from
 *    the SAME requester within OPEN_DEDUPE_WINDOW_SECONDS of the previous
 *    recorded event for that recipient. That collapses the classic duplicate
 *    traffic — preview proxies re-fetching, client render passes, network
 *    retries — into a single event while still counting genuine later opens
 *    (a human re-opening the email, or rendering from a different network).
 *
 * METRICS DERIVED FROM THIS (documented in the UI):
 *  - Unique recorded opens = distinct recipients with ≥1 event.
 *  - Total recorded opens = all event rows.
 *  - Estimated human opens = events where `kind != "automated"`.
 *  - A recipient with no event is "no recorded open" — this NEVER means "not
 *    read": image blocking and privacy protections silence tracking.
 */

import { createHmac } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";
import { classifyOpenRequest, type OpenKind } from "@/lib/analytics/tracking";

/** 1x1 transparent GIF — the entire body of the tracking response. */
export const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

function requesterHash(ip: string | null | undefined): string {
  // Only an HMAC of the identity is ever stored — never the raw IP.
  return createHmac("sha256", env.SESSION_SECRET)
    .update(ip?.trim() || "unknown")
    .digest("hex");
}

/** Shared with click ingestion so both collapse same-requester bursts identically. */
export { requesterHash };

export interface RecordOpenResult {
  /** true = a new EmailOpenEvent was written. */
  recorded: boolean;
  kind: OpenKind;
}

/**
 * Ingests one pixel request. Never throws for missing/invalid tokens —
 * unknown tokens are a 204-style no-op, and a failure to record is silent so
 * the endpoint can never error the renderer.
 */
export async function recordOpen(
  trackingId: string,
  request: { userAgent?: string | null; ip?: string | null },
  step = 0,
): Promise<RecordOpenResult> {
  if (!trackingId) return { recorded: false, kind: "unknown" };

  const recipient = await prisma.campaignRecipient.findFirst({
    where: { trackingId },
    include: { campaign: true },
  });
  if (!recipient?.campaign) return { recorded: false, kind: "unknown" };
  if (!recipient.campaign.trackingEnabled) return { recorded: false, kind: "unknown" };

  const kind = classifyOpenRequest(request.userAgent);
  const hash = requesterHash(request.ip);
  const windowMs = env.OPEN_DEDUPE_WINDOW_SECONDS * 1000;
  const followUpStep = step > 0 ? step : null;

  if (windowMs > 0) {
    const last = await prisma.emailOpenEvent.findFirst({
      where: { recipientId: recipient.id, followUpStep },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, requesterHash: true },
    });
    if (
      last &&
      last.requesterHash === hash &&
      Date.now() - last.createdAt.getTime() < windowMs
    ) {
      return { recorded: false, kind };
    }
  }

  const campaign = recipient.campaign;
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

  await prisma.emailOpenEvent
    .create({
      data: {
        userId: campaign.userId,
        campaignId: campaign.id,
        recipientId: recipient.id,
        provider,
        mailboxId,
        kind,
        requesterHash: hash,
        followUpStep,
      },
    })
    .catch(() => undefined);

  return { recorded: true, kind };
}