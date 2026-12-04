import { processDueRecipients, markCompletedCampaigns, lastTickSkips } from "@/lib/worker";
import { processDueFollowUps } from "@/lib/followups/worker";
import { requireCronSecret } from "@/lib/cron-auth";
import { runOpenerAutomation } from "@/lib/opener-automation";
import { jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * One campaign-worker tick, driven by the scheduler instead of a PM2 loop.
 *
 * Mirrors the exact per-tick sequence of `runWorker()` in src/lib/worker.ts —
 * sends, then follow-ups, then completion marking — so behaviour on Vercel is
 * identical to the local worker for a single pass. The pacing that used to come
 * from the 20s poll loop now comes from the scheduler firing this route.
 *
 * All three workers claim work atomically (pending -> sending with a lease), so
 * overlapping invocations cannot double-send.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const started = Date.now();
  try {
    // Add engaged openers to opener campaigns before picking what to send.
    let openersAdded = 0;
    try {
      openersAdded = await runOpenerAutomation();
    } catch (err) {
      console.error("[cron/campaigns] opener automation failed", err);
    }
    const processed = await processDueRecipients();
    const followUpsProcessed = await processDueFollowUps();
    const completed = await markCompletedCampaigns();

    return jsonResponse({
      ok: true,
      tick: "campaigns",
      processed,
      openersAdded,
      skips: { ...lastTickSkips },
      followUpsProcessed,
      completedCampaigns: completed.length,
      durationMs: Date.now() - started,
    });
  } catch (err) {
    // Log server-side; never echo the error text to the caller (it can carry
    // connection strings or provider responses).
    console.error("[cron/campaigns] tick failed", err);
    return jsonResponse({ ok: false, tick: "campaigns" }, 500);
  }
}
