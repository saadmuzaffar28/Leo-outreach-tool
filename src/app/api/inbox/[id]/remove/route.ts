import { getSession } from "@/lib/auth";
import { assertSameOrigin, forbidden, jsonResponse, notFound } from "@/lib/http";
import { removeInboxContact } from "@/lib/inbox";

export const dynamic = "force-dynamic";

/** Suppress the sender, stop their follow-ups and archive the message. */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  const result = await removeInboxContact(session.sub, params.id);
  if (!result) return notFound("Message not found");
  return jsonResponse({ ok: true, ...result });
}
