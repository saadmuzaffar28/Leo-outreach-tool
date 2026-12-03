import { getSession } from "@/lib/auth";
import { forbidden, jsonResponse } from "@/lib/http";
import { listInbox, type InboxView } from "@/lib/inbox";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return forbidden();
  const url = new URL(req.url);
  const viewParam = url.searchParams.get("view");
  const views: InboxView[] = ["all", "leads", "unread", "spam", "archived"];
  const view: InboxView = views.includes(viewParam as InboxView) ? (viewParam as InboxView) : "all";
  const result = await listInbox(session.sub, {
    view,
    mailbox: url.searchParams.get("mailbox") || undefined,
    q: url.searchParams.get("q") || undefined,
    before: url.searchParams.get("before") || undefined,
  });
  return jsonResponse(result);
}
