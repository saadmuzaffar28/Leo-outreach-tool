import { getSession } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse } from "@/lib/http";
import { InboxReplyError, sendInboxReply } from "@/lib/inbox";
import { SmtpError, classifySmtpError } from "@/lib/smtp";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request, { params }: { params: { id: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let body: { body?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (typeof body.body !== "string") return badRequest("Reply text is required");
  try {
    const sent = await sendInboxReply(session.sub, params.id, body.body);
    return jsonResponse({ sent }, 201);
  } catch (err) {
    if (err instanceof InboxReplyError) return badRequest(err.message);
    const smtp = err instanceof SmtpError ? err : classifySmtpError(err);
    console.error("[inbox/reply] send failed", smtp.code);
    return jsonResponse({ error: smtp.userMessage ?? "The mailbox could not send this reply." }, 502);
  }
}
