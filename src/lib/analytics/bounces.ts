/**
 * Bounce recording — evidence-backed only.
 *
 * WHAT IS A BOUNCE HERE (and what is NOT):
 *  - A BounceEvent is written ONLY when the SENDING SERVER itself refused the
 *    envelope recipient (nodemailer `rejected`). That is a per-address,
 *    server-reported outcome — a real bounce signal.
 *  - A failure BEFORE acceptance (auth, TLS, connection, DNS, quota, a throw
 *    from the Gmail/Graph APIs) is a SEND FAILURE. It is recorded on the
 *    recipient row and in the failure analytics, never as a BounceEvent.
 *  - Gmail / Graph: with the scopes this app holds there is no inbound bounce
 *    notification feed, so their bounce outcomes are shown as "unavailable"
 *    in the UI — never invented.
 *
 * CLASSIFICATION is a documented heuristic over the server reply code:
 *  - 4xx and 5.2.2 / 5.2.3 / 552  → soft (transient / mailbox full)
 *  - 550 / 551 / 553 / 554, 5.1.x (no such user), 5.7.x (policy/block) → hard
 *  - any other 5xx                  → hard (permanent failure by RFC 5321)
 *  - no parseable code              → other
 *
 * Only the KIND and a short code are stored — never the raw server reply,
 * because SMTP servers routinely quote credentials back in their responses.
 *
 * IDEMPOTENCY: (recipientId, dedupeKey) is unique; `dedupeKey` is derived from
 * the send attempt number, so retries and repeated identical notifications
 * can never inflate bounce counts.
 */

import { prisma } from "@/lib/prisma";

export type BounceKind = "hard" | "soft" | "other";

export interface BounceClass {
  kind: BounceKind;
  code: string | null;
}

const ENHANCED_CODE = /\b([45](?:\.\d{1,3}){1,3})\b/;
const THREE_DIGIT_CODE = /\b([45]\d\d)\b/;

export function classifySmtpBounce(response: string | undefined): BounceClass {
  const raw = (response ?? "").replace(/\s+/g, " ").trim();
  const code = raw.match(ENHANCED_CODE)?.[1] ?? raw.match(THREE_DIGIT_CODE)?.[1] ?? null;
  const leading = code ? code[0] : "x";

  if (leading === "4") return { kind: "soft", code };
  if (leading === "5") {
    // Transient-flavoured 5.x: mailbox full / over quota.
    if (code === "552" || code === "5.2.2" || code === "5.2.3") {
      return { kind: "soft", code };
    }
    // Classic permanent: no such user / mailbox unavailable / policy block.
    if (
      (code !== null && /^(550|551|553|554)$/.test(code)) ||
      (code !== null && /^5\.[17]\./.test(code))
    ) {
      return { kind: "hard", code };
    }
    return { kind: "hard", code };
  }
  return { kind: "other", code: null };
}

export const BOUNCE_KIND_LABELS: Record<BounceKind, string> = {
  hard: "Hard bounce",
  soft: "Soft bounce",
  other: "Delivery failure",
};

export interface SmtpRejectionInput {
  userId: string;
  campaignId: string;
  recipientId: string;
  mailboxId: string;
  /** Send attempt number (1-based) — becomes part of the dedupe key. */
  attempts: number;
  /** Raw server reply, classified in-memory; never stored verbatim. */
  response?: string;
}

/**
 * Records one confirmed SMTP envelope rejection. Idempotent per attempt, so a
 * double-call (or a re-processed tick after a crash) cannot double-count.
 */
export async function recordSmtpRejection(input: SmtpRejectionInput): Promise<BounceKind> {
  const { kind, code } = classifySmtpBounce(input.response);
  const dedupeKey = `smtp:${input.attempts}`;
  await prisma.bounceEvent.upsert({
    where: {
      recipientId_dedupeKey: { recipientId: input.recipientId, dedupeKey },
    },
    update: {},
    create: {
      userId: input.userId,
      campaignId: input.campaignId,
      recipientId: input.recipientId,
      provider: "smtp",
      mailboxId: input.mailboxId,
      kind,
      code,
      source: "smtp_rejected",
      dedupeKey,
    },
  });
  return kind;
}