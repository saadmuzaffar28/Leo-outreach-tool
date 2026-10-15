/**
 * Follow-up sequence — pure unit tests (no database, no network).
 *
 * Covers the deterministic core of the feature: step normalisation and
 * validation, the send-time model, subject/threading helpers, and the full
 * stop-condition matrix. The database-backed behaviour (claiming, advancement,
 * persistence) lives in followups.integration.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
  FOLLOWUP_DEFAULT_DELAY_DAYS,
  FOLLOWUP_MAX_STEPS,
  buildReferences,
  clampDelayDays,
  cumulativeDayOffsets,
  nextScheduledFor,
  normalizeFollowUpSteps,
  replySubject,
  validateFollowUpSteps,
} from "@/lib/followups/plan";
import { FOLLOWUP_CANCEL_LABELS, decideFollowUp, type FollowUpStopState } from "@/lib/followups/eligibility";
import {
  extractFollowUpStep,
  extractTrackingTokens,
  followUpMessageId,
  trackingMessageId,
} from "@/lib/analytics/tracking";

const TOKEN = "K".repeat(32);

/** Every stop condition cleared — the baseline the matrix is varied from. */
function clearState(overrides: Partial<FollowUpStopState> = {}): FollowUpStopState {
  return {
    campaignStatus: "active",
    sequencePaused: false,
    recipientStatus: "sent",
    hasGenuineReply: false,
    hasHardBounce: false,
    suppressed: false,
    manuallyStopped: false,
    ...overrides,
  };
}

// ===========================================================================
// 1. Step normalisation & validation
// ===========================================================================

describe("normalizeFollowUpSteps", () => {
  it("caps the sequence at 5 steps and numbers them from 1 in order", () => {
    const steps = normalizeFollowUpSteps(
      Array.from({ length: 8 }, (_, i) => ({ templateId: `tpl-${i}`, delayDays: 3 })),
    );
    expect(steps).toHaveLength(FOLLOWUP_MAX_STEPS);
    expect(steps.map((s) => s.stepNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(steps.map((s) => s.templateId)).toEqual(["tpl-0", "tpl-1", "tpl-2", "tpl-3", "tpl-4"]);
  });

  it("clamps delays into range and defaults missing/invalid delays to 14", () => {
    expect(clampDelayDays(0)).toBe(1);
    expect(clampDelayDays(-5)).toBe(1);
    expect(clampDelayDays(9999)).toBe(365);
    expect(clampDelayDays("abc")).toBe(FOLLOWUP_DEFAULT_DELAY_DAYS);
    expect(clampDelayDays(undefined)).toBe(FOLLOWUP_DEFAULT_DELAY_DAYS);
    const steps = normalizeFollowUpSteps([{ templateId: "a", delayDays: 0 }, { templateId: "b" }]);
    expect(steps[0].delayDays).toBe(1);
    expect(steps[1].delayDays).toBe(FOLLOWUP_DEFAULT_DELAY_DAYS);
  });

  it("drops a blank template id and tolerates junk input", () => {
    const steps = normalizeFollowUpSteps([{ templateId: "  ", delayDays: 5 }, null, "oops"]);
    expect(steps).toHaveLength(3);
    expect(steps[0].templateId).toBeNull();
  });
});

describe("validateFollowUpSteps", () => {
  it("rejects an empty sequence and a missing template", () => {
    expect(validateFollowUpSteps([]).ok).toBe(false);
    const check = validateFollowUpSteps([{ stepNumber: 1, templateId: null, delayDays: 14 }]);
    expect(check.ok).toBe(false);
    expect(check.errors.join(" ")).toMatch(/template/i);
  });

  it("accepts a well-formed 1-step sequence", () => {
    const check = validateFollowUpSteps([{ stepNumber: 1, templateId: "tpl", delayDays: 14 }]);
    expect(check).toEqual({ ok: true, errors: [] });
  });
});

describe("cumulativeDayOffsets", () => {
  it("sums per-step delays into scheduled-day offsets", () => {
    expect(cumulativeDayOffsets([{ delayDays: 14 }, { delayDays: 14 }, { delayDays: 7 }])).toEqual([
      14, 28, 35,
    ]);
  });
});

// ===========================================================================
// 2. Timing model — anchored to the real send, never the campaign date
// ===========================================================================

describe("nextScheduledFor", () => {
  it("is measured from the preceding message's send time", () => {
    const sentAt = new Date("2026-10-01T09:00:00.000Z");
    expect(nextScheduledFor(sentAt, 14).toISOString()).toBe("2026-10-15T09:00:00.000Z");
  });

  it("chains: a step's anchor is the PREVIOUS step's actual send, not the initial date", () => {
    const initial = new Date("2026-10-01T09:00:00.000Z");
    // Step 1 is actually sent late (say the worker was down for a day).
    const step1SentAt = new Date("2026-10-02T09:00:00.000Z");
    const step1 = nextScheduledFor(initial, 14);
    const step2 = nextScheduledFor(step1SentAt, 14);
    expect(step1.toISOString()).toBe("2026-10-15T09:00:00.000Z");
    // Anchored to the real step-1 send, so spacing is preserved (not 14 days
    // after the original schedule).
    expect(step2.toISOString()).toBe("2026-10-16T09:00:00.000Z");
  });
});

// ===========================================================================
// 3. Subject + threading helpers
// ===========================================================================

describe("replySubject", () => {
  it("prefixes Re: exactly once", () => {
    expect(replySubject("Quick question")).toBe("Re: Quick question");
    expect(replySubject("Re: Quick question")).toBe("Re: Quick question");
    expect(replySubject("RE: Already")).toBe("RE: Already");
    expect(replySubject("   ")).toBe("Re:");
  });
});

describe("buildReferences", () => {
  it("appends the previous Message-ID and dedupes", () => {
    expect(buildReferences(null, "<a@x>")).toBe("<a@x>");
    expect(buildReferences("<a@x> <b@x>", "<c@x>")).toBe("<a@x> <b@x> <c@x>");
    expect(buildReferences("<a@x> <b@x>", "<b@x>")).toBe("<a@x> <b@x>");
    expect(buildReferences(null, null)).toBeNull();
  });
});

describe("follow-up Message-ID round-trip", () => {
  it("encodes the step after the token and reads it back", () => {
    const id = followUpMessageId(TOKEN, 3, "sender@sub.example");
    expect(id).toBe(`<leo-${TOKEN}.f3@sub.example>`);
    expect(extractFollowUpStep(id)).toBe(3);
  });

  it("still yields the EXACT tracking token (so reply attribution is unchanged)", () => {
    const id = followUpMessageId(TOKEN, 2, "sender@sub.example");
    expect(extractTrackingTokens(id)).toEqual([TOKEN]);
  });

  it("returns null for an initial-email Message-ID (no step suffix)", () => {
    expect(extractFollowUpStep(trackingMessageId(TOKEN, "sender@sub.example"))).toBeNull();
  });
});

// ===========================================================================
// 4. Stop-condition matrix
// ===========================================================================

describe("decideFollowUp — permanent stops", () => {
  it("cancels on a genuine reply", () => {
    expect(decideFollowUp(clearState({ hasGenuineReply: true }))).toMatchObject({
      action: "cancel",
      reason: "replied",
    });
  });

  it("cancels on a hard bounce", () => {
    expect(decideFollowUp(clearState({ hasHardBounce: true }))).toMatchObject({
      action: "cancel",
      reason: "bounced",
    });
  });

  it("cancels when the recipient is suppressed (unsubscribed)", () => {
    expect(decideFollowUp(clearState({ suppressed: true }))).toMatchObject({
      action: "cancel",
      reason: "suppressed",
    });
  });

  it("cancels on a manual stop", () => {
    expect(decideFollowUp(clearState({ manuallyStopped: true }))).toMatchObject({
      action: "cancel",
      reason: "manual",
    });
  });

  it("cancels when the campaign is stopped or completed", () => {
    for (const status of ["stopped", "completed"]) {
      expect(decideFollowUp(clearState({ campaignStatus: status }))).toMatchObject({
        action: "cancel",
        reason: "campaign_cancelled",
      });
    }
  });

  it("cancels when the recipient is no longer eligible", () => {
    for (const status of ["failed", "skipped"]) {
      expect(decideFollowUp(clearState({ recipientStatus: status }))).toMatchObject({
        action: "cancel",
        reason: "ineligible",
      });
    }
  });

  it("prefers a permanent stop over a transient deferral (reply wins over pause)", () => {
    // A reply that arrives while the campaign is paused must still cancel.
    expect(
      decideFollowUp(clearState({ hasGenuineReply: true, campaignStatus: "paused" })),
    ).toMatchObject({ action: "cancel", reason: "replied" });
  });
});

describe("decideFollowUp — transient deferrals", () => {
  it("defers while the sequence itself is paused", () => {
    expect(decideFollowUp(clearState({ sequencePaused: true }))).toMatchObject({
      action: "defer",
      detail: "sequence_paused",
    });
  });

  it("defers while the campaign is paused", () => {
    expect(decideFollowUp(clearState({ campaignStatus: "paused" }))).toMatchObject({
      action: "defer",
      detail: "campaign_paused",
    });
  });

  it("defers when the initial email has not been accepted yet", () => {
    for (const status of ["pending", "sending"]) {
      expect(decideFollowUp(clearState({ recipientStatus: status }))).toMatchObject({
        action: "defer",
        detail: "initial_not_sent",
      });
    }
  });
});

describe("decideFollowUp — happy path", () => {
  it("sends when every condition is clear", () => {
    expect(decideFollowUp(clearState())).toEqual({ action: "send", reason: null });
  });

  it("has a human label for every cancel reason", () => {
    for (const label of Object.values(FOLLOWUP_CANCEL_LABELS)) {
      expect(label.length).toBeGreaterThan(0);
    }
  });
});
