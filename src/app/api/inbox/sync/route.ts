import { getSession } from "@/lib/auth";
import { assertSameOrigin, forbidden, jsonResponse } from "@/lib/http";
import { rescanInboxes, syncRepliesOnce } from "@/lib/analytics/reply-worker";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Pull new replies from every mailbox of the signed-in login now, instead of
 * waiting for the 5-minute cron. `{ rescanDays: N }` (1-60) first rewinds each
 * mailbox N days so older replies get their body and lead link filled in.
 */
export async function POST(req: Request) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let rescanDays = 0;
  try {
    const body = (await req.json()) as { rescanDays?: unknown };
    if (typeof body.rescanDays === "number") rescanDays = Math.min(Math.max(Math.floor(body.rescanDays), 0), 60);
  } catch {
    /* empty body = plain sync */
  }
  if (rescanDays > 0) await rescanInboxes(session.sub, rescanDays);
  const started = Date.now();
  const summary = await syncRepliesOnce({ userId: session.sub });
  return jsonResponse({ ok: true, ...summary, durationMs: Date.now() - started });
}
