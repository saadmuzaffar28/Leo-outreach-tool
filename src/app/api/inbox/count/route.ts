import { getSession } from "@/lib/auth";
import { forbidden, jsonResponse } from "@/lib/http";
import { unreadInboxCount } from "@/lib/inbox";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session) return forbidden();
  return jsonResponse({ unread: await unreadInboxCount(session.sub) });
}
