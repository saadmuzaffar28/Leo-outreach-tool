/**
 * Pure stop-condition decision for a follow-up send.
 *
 * Called IMMEDIATELY BEFORE a due follow-up is claimed/sent, against the
 * recipient's up-to-date state. Keeping it pure makes the whole stop matrix
 * unit-testable without a database.
 *
 * Two distinct outcomes besides "send":
 *   cancel — a permanent stop. The pending job (and, at the worker's
 *            discretion, the whole remaining sequence) is cancelled.
 *   defer  — a transient condition (campaign paused, sequence paused, initial
 *            email not yet sent). The job stays pending and is retried later.
 *
 * Ordering matters: permanent stops are evaluated before deferrals, so a reply
 * that arrives while a campaign is paused still cancels the sequence.
 */

export type FollowUpAction = "send" | "defer" | "cancel";

/** Machine reasons stored on the job's cancelledReason. */
export type FollowUpStopReason =
  | "replied"
  | "bounced"
  | "suppressed"
  | "manual"
  | "campaign_cancelled"
  | "ineligible";

export interface FollowUpStopState {
  /** draft | active | paused | stopped | completed */
  campaignStatus: string;
  /** Campaign.followUpPaused — the sequence's own pause switch. */
  sequencePaused: boolean;
  /** pending | sending | sent | failed | skipped — the initial email's status. */
  recipientStatus: string;
  /** A genuine (non-auto, non-DSN) reply was attributed to this recipient. */
  hasGenuineReply: boolean;
  /** A hard bounce was recorded for this recipient. */
  hasHardBounce: boolean;
  /** On the suppression list (includes unsubscribes). */
  suppressed: boolean;
  /** CampaignRecipient.followUpStoppedAt is set (manual stop). */
  manuallyStopped: boolean;
}

export interface FollowUpDecision {
  action: FollowUpAction;
  reason: FollowUpStopReason | null;
  /** Human-readable explanation for deferrals, for logging only. */
  detail?: string;
}

export function decideFollowUp(state: FollowUpStopState): FollowUpDecision {
  // --- Permanent stops -----------------------------------------------------
  if (state.campaignStatus === "stopped" || state.campaignStatus === "completed") {
    return { action: "cancel", reason: "campaign_cancelled" };
  }
  if (state.hasGenuineReply) return { action: "cancel", reason: "replied" };
  if (state.hasHardBounce) return { action: "cancel", reason: "bounced" };
  if (state.suppressed) return { action: "cancel", reason: "suppressed" };
  if (state.manuallyStopped) return { action: "cancel", reason: "manual" };
  if (state.recipientStatus === "failed" || state.recipientStatus === "skipped") {
    return { action: "cancel", reason: "ineligible" };
  }

  // --- Transient deferrals -------------------------------------------------
  if (state.sequencePaused) {
    return { action: "defer", reason: null, detail: "sequence_paused" };
  }
  if (state.campaignStatus === "paused") {
    return { action: "defer", reason: null, detail: "campaign_paused" };
  }
  if (state.campaignStatus !== "active") {
    return { action: "defer", reason: null, detail: "campaign_not_active" };
  }
  if (state.recipientStatus !== "sent") {
    // The initial email has not been accepted yet — never send ahead of it.
    return { action: "defer", reason: null, detail: "initial_not_sent" };
  }

  return { action: "send", reason: null };
}

/** Layout label for a cancel reason, shared by the API/UI. */
export const FOLLOWUP_CANCEL_LABELS: Record<FollowUpStopReason, string> = {
  replied: "Recipient replied",
  bounced: "Hard bounce",
  suppressed: "Unsubscribed / suppressed",
  manual: "Manually stopped",
  campaign_cancelled: "Campaign cancelled",
  ineligible: "No longer eligible",
};
