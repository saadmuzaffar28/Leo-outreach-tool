import { warmupTick } from "@/lib/warmup/worker";
import { requireCronSecret } from "@/lib/cron-auth";
import { jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * One warm-up tick, driven by the scheduler instead of a PM2 loop.
 *
 * Warm-up is deliberately kept on its own endpoint (and its own schedule) so it
 * can never starve or delay real campaign sending — the same separation the
 * local deployment gets from running it as a distinct PM2 process.
 *
 * Jobs are claimed with a lease, so overlapping invocations are safe.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const started = Date.now();
  try {
    const result = await warmupTick();
    return jsonResponse({ ok: true, tick: "warmup", ...result, durationMs: Date.now() - started });
  } catch (err) {
    console.error("[cron/warmup] tick failed", err);
    return jsonResponse({ ok: false, tick: "warmup" }, 500);
  }
}
