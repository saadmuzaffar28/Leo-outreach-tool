import { HEALTH_LABELS, HEALTH_TONE, type HealthScore } from "@/lib/analytics/health";

const TONE_CLASS: Record<"success" | "warning" | "danger" | "muted", string> = {
  success: "bg-emerald-50 text-emerald-700",
  warning: "bg-amber-50 text-amber-700",
  danger: "bg-red-50 text-red-700",
  muted: "bg-slate-100 text-slate-500",
};

/**
 * Transparent health badge. Shows the numeric score only when the mailbox had
 * enough accepted sends to be scored; otherwise it reads "Not enough data" —
 * a mailbox is never labelled healthy just because it has no errors.
 */
export function HealthBadge({ health }: { health: HealthScore }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${TONE_CLASS[HEALTH_TONE[health.level]]}`}
    >
      {HEALTH_LABELS[health.level]}
      {health.score !== null ? <span className="font-semibold">· {health.score}</span> : null}
    </span>
  );
}

/** The reasons behind a score, rendered verbatim so the number is explainable. */
export function HealthReasons({ health }: { health: HealthScore }) {
  return (
    <ul className="mt-2 space-y-1 text-xs text-slate-500">
      {health.reasons.map((r, i) => (
        <li key={i}>• {r}</li>
      ))}
    </ul>
  );
}
