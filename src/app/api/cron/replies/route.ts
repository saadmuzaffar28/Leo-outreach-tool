import { syncRepliesOnce, cleanupTrackingEvents } from "@/lib/analytics/reply-worker";
import { requireCronSecret } from "@/lib/cron-auth";
import { jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * One reply-sync tick: poll Gmail + IMAP for replies, bounces and
 * unsubscribes, then purge tracking events past retention.
 *
 * This is the signal that stops follow-ups. Until it runs, a prospect who
 * replied would keep receiving step 2, 3, 4 — so this endpoint must stay
 * scheduled at least as often as the campaign endpoint.
 *
 * `syncRepliesOnce` is checkpointed per mailbox (MailboxSyncCheckpoint), so a
 * partially-completed pass resumes where it left off and never reprocesses the
 * whole mailbox. It never throws — a dead mailbox is reported as unavailable.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const started = Date.now();
  try {
    const summary = await syncRepliesOnce();

    // Retention purge rides along on the same tick, exactly as it did inside
    // the local run loop — no separate schedule needed.
    let purged = 0;
    try {
      purged = await cleanupTrackingEvents();
    } catch (err) {
      console.error("[cron/replies] retention purge failed", err);
    }

    return jsonResponse({ ok: true, tick: "replies", ...summary, purged, durationMs: Date.now() - started });
  } catch (err) {
    console.error("[cron/replies] tick failed", err);
    return jsonResponse({ ok: false, tick: "replies" }, 500);
  }
}
