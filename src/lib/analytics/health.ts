/**
 * Transparent, explainable mailbox health score.
 *
 * WHAT THIS SCORE IS (and is NOT):
 *  - It is a documented heuristic over THIS app's own telemetry: accepted
 *    sends, hard/soft bounces, send failures, recent sync errors and DNS
 *    authentication lookups. Every deduction is listed in `reasons`.
 *  - It is NOT a provider reputation score and NOT a deliverability
 *    guarantee. Receivers neutralise a perfect score with shared-IP pools,
 *    tenant-level policy and spam-trap scoring that no sender tool can see.
 *    The UI repeats this caveat next to every score.
 *  - Below the minimum accepted-send threshold the score is undefined and the
 *    UI says "Not enough data" — "no data" is never named "healthy".
 *
 * SCORING (all thresholds env-configurable, documented in env.ts):
 *  - start at 100
 *  - hard bounces  > max(5%):  -25
 *  - soft bounces  > max(10%): -10
 *  - send failures > max(8%):  -15
 *  - mailbox stuck in error/unavailable sync state on this window: -5
 *  - DNS: SPF failed -15, DKIM failed -15, DMARC failed -10, MX failed -10;
 *    a failed LOOKUP (network/timeout) is a smaller -5 each, because it says
 *    nothing about the domain's actual records.
 *  - clamp to [0, 100].
 */

import { env } from "@/lib/env";
import type { DnsCheck } from "@/lib/analytics/dns";

export type HealthLevel = "healthy" | "warning" | "poor" | "insufficient";

export interface MailboxHealthSignals {
  accepted: number;
  attemptedBounces: number;
  hardBounces: number;
  softBounces: number;
  otherBounces: number;
  sendFailures: number;
  recentErrors: number;
  dnsChecks: DnsCheck[];
}

export interface HealthScore {
  score: number | null;
  level: HealthLevel;
  reasons: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export function computeHealthScore(signals: MailboxHealthSignals): HealthScore {
  if (signals.accepted < env.LEO_MAILBOX_MIN_ATTEMPTS) {
    return {
      score: null,
      level: "insufficient",
      reasons: [
        `Not enough data: ${signals.accepted} accepted send${signals.accepted === 1 ? "" : "s"} in the last ${env.LEO_HEALTH_WINDOW_DAYS} day window (minimum ${env.LEO_MAILBOX_MIN_ATTEMPTS} to score).`,
      ],
    };
  }

  const reasons: string[] = [];
  let score = 100;

  const hardRate = signals.attemptedBounces > 0 ? signals.hardBounces / signals.attemptedBounces : 0;
  const softRate = signals.attemptedBounces > 0 ? signals.softBounces / signals.attemptedBounces : 0;
  const failRate = signals.accepted > 0 ? signals.sendFailures / signals.accepted : 0;

  if (hardRate > env.LEO_HEALTH_HARD_BOUNCE_MAX) {
    score -= 25;
    reasons.push(`Hard bounce rate ${Math.round(hardRate * 100)}% exceeds ${Math.round(env.LEO_HEALTH_HARD_BOUNCE_MAX * 100)}% (−25).`);
  }
  if (softRate > env.LEO_HEALTH_SOFT_BOUNCE_MAX) {
    score -= 10;
    reasons.push(`Soft bounce rate ${Math.round(softRate * 100)}% exceeds ${Math.round(env.LEO_HEALTH_SOFT_BOUNCE_MAX * 100)}% (−10).`);
  }
  if (failRate > env.LEO_HEALTH_SEND_FAIL_MAX) {
    score -= 15;
    reasons.push(`Send failure rate ${Math.round(failRate * 100)}% exceeds ${Math.round(env.LEO_HEALTH_SEND_FAIL_MAX * 100)}% (−15).`);
  }
  if (signals.recentErrors > 0) {
    score -= 5;
    reasons.push(`${signals.recentErrors} recent sync error(s) since the last successful sync (−5).`);
  }

  for (const check of signals.dnsChecks) {
    const label = check.record;
    if (check.status === "fail") {
      const penalty = label === "SPF" || label === "DKIM" ? 15 : label === "DMARC" ? 10 : 10;
      score -= penalty;
      reasons.push(`${label} not configured (${check.detail}) −${penalty}.`);
    } else if (check.status === "error") {
      score -= 5;
      reasons.push(`${label} lookup failed or timed out — recorded, not counted as a record failure (−5).`);
    }
  }

  score = Math.max(0, Math.min(100, score));
  let level: HealthLevel = "poor";
  if (score >= 80) level = "healthy";
  else if (score >= 50) level = "warning";

  if (reasons.length === 0) {
    reasons.push("All monitored signals within limits — this reflects app telemetry only, not provider reputation.");
  }

  return { score: score as number, level, reasons };
}

export const HEALTH_LABELS: Record<HealthLevel, string> = {
  healthy: "Healthy",
  warning: "Warning",
  poor: "Poor",
  insufficient: "Not enough data",
};

export const HEALTH_TONE: Record<HealthLevel, "success" | "warning" | "danger" | "muted"> = {
  healthy: "success",
  warning: "warning",
  poor: "danger",
  insufficient: "muted",
};

export function percent(n: number): string {
  return `${round1(n)}%`;
}