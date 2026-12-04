import { getSession } from "@/lib/auth";
import { forbidden, jsonResponse } from "@/lib/http";
import { listOpened } from "@/lib/opened";

export const dynamic = "force-dynamic";

/** GET /api/opened?days=30&campaignId=&noReply=1&minOpens=1 */
export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return forbidden();
  const u = new URL(req.url);
  const rows = await listOpened(session.sub, {
    days: Number(u.searchParams.get("days")) || 30,
    campaignId: u.searchParams.get("campaignId") || undefined,
    noReplyOnly: u.searchParams.get("noReply") === "1",
    minOpens: Number(u.searchParams.get("minOpens")) || 1,
  });
  return jsonResponse({ rows });
}
