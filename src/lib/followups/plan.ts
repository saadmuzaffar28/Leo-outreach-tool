/**
 * Pure planning/validation helpers for automated follow-up sequences.
 *
 * No I/O and no Prisma imports: everything here is deterministic and unit
 * testable, and is shared by the API (validation, UI day maths) and the worker
 * (scheduling maths).
 *
 * TIMING MODEL — a follow-up's send time is anchored to the *successful send*
 * of the preceding message, never to the campaign's creation date:
 *
 *   scheduledFor(step 1) = initialSentAt + delayDays(1)
 *   scheduledFor(step N) = stepN-1.sentAt + delayDays(N)
 *
 * Because only the NEXT step is ever created (when the previous one succeeds),
 * an overdue step is sent once and the following step is then measured from
 * that actual send — so a restart or provider backoff can never collapse the
 * spacing or fire a burst of stale follow-ups.
 */

/** Hard cap on sequence length (product requirement: 1–5). */
export const FOLLOWUP_MAX_STEPS = 5;
export const FOLLOWUP_DEFAULT_DELAY_DAYS = 14;
export const FOLLOWUP_MIN_DELAY_DAYS = 1;
export const FOLLOWUP_MAX_DELAY_DAYS = 365;

export const DAY_MS = 86_400_000;

export interface FollowUpStepConfig {
  stepNumber: number;
  templateId: string | null;
  delayDays: number;
}

export interface FollowUpStepInput {
  templateId?: string | null;
  delayDays?: number | null;
}

/** Clamp an arbitrary delay to whole days within the allowed range. */
export function clampDelayDays(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return FOLLOWUP_DEFAULT_DELAY_DAYS;
  return Math.min(FOLLOWUP_MAX_DELAY_DAYS, Math.max(FOLLOWUP_MIN_DELAY_DAYS, n));
}

/**
 * Normalise user-supplied steps: cap at FOLLOWUP_MAX_STEPS, assign 1-based
 * step numbers in the given order, drop blank template ids and clamp delays.
 */
export function normalizeFollowUpSteps(input: unknown): FollowUpStepConfig[] {
  const list = Array.isArray(input) ? input.slice(0, FOLLOWUP_MAX_STEPS) : [];
  return list.map((raw, index) => {
    const s = (raw ?? {}) as FollowUpStepInput;
    const templateId = typeof s.templateId === "string" ? s.templateId.trim() : "";
    return {
      stepNumber: index + 1,
      templateId: templateId || null,
      delayDays: clampDelayDays(s.delayDays),
    };
  });
}

/**
 * Cumulative day offsets for the UI ("scheduled day" column), e.g. delays
 * [14,14,14] => [14, 28, 42].
 */
export function cumulativeDayOffsets(steps: readonly { delayDays: number }[]): number[] {
  let acc = 0;
  return steps.map((s) => (acc += clampDelayDays(s.delayDays)));
}

/**
 * Structural validation for a sequence. Returns every problem rather than the
 * first, so the UI can show them all at once.
 */
export function validateFollowUpSteps(steps: readonly FollowUpStepConfig[]): {
  ok: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (steps.length < 1) {
    errors.push("At least one follow-up step is required when follow-ups are enabled");
  }
  if (steps.length > FOLLOWUP_MAX_STEPS) {
    errors.push(`At most ${FOLLOWUP_MAX_STEPS} follow-up steps are allowed`);
  }
  steps.forEach((s, i) => {
    if (!s.templateId) errors.push(`Follow-up ${i + 1} needs an email template`);
    if (s.delayDays < FOLLOWUP_MIN_DELAY_DAYS || s.delayDays > FOLLOWUP_MAX_DELAY_DAYS) {
      errors.push(
        `Follow-up ${i + 1} delay must be ${FOLLOWUP_MIN_DELAY_DAYS}–${FOLLOWUP_MAX_DELAY_DAYS} days`,
      );
    }
  });
  return { ok: errors.length === 0, errors };
}

/** Send time for a step given the preceding message's successful send time. */
export function nextScheduledFor(previousSentAt: Date, delayDays: number): Date {
  return new Date(previousSentAt.getTime() + clampDelayDays(delayDays) * DAY_MS);
}

/**
 * Subject line for a follow-up: prefix "Re: " exactly once so the message
 * threads in clients that key off the subject, without stacking "Re: Re:".
 */
export function replySubject(subject: string): string {
  const s = subject.trim();
  if (s === "") return "Re:";
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/**
 * Build the RFC 5322 References chain for a follow-up: the preceding message's
 * own References (if any) followed by the preceding Message-ID. Dedupes so a
 * step is never listed twice.
 */
export function buildReferences(
  previousReferences: string | null | undefined,
  previousMessageId: string | null | undefined,
): string | null {
  const chain = (previousReferences ?? "").trim();
  const parts = chain ? [chain] : [];
  if (previousMessageId && previousMessageId.trim() !== "" && !chain.includes(previousMessageId)) {
    parts.push(previousMessageId.trim());
  }
  const out = parts.join(" ").trim();
  return out || null;
}
