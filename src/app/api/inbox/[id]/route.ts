import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse, notFound } from "@/lib/http";
import { getInboxMessage } from "@/lib/inbox";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const session = await getSession();
  if (!session) return forbidden();
  const message = await getInboxMessage(session.sub, params.id);
  if (!message) return notFound("Message not found");
  if (!message.isRead) {
    await prisma.emailReplyEvent.update({ where: { id: message.id }, data: { isRead: true } });
    message.isRead = true;
  }
  return jsonResponse({ message });
}

/** { isRead?: boolean, archived?: boolean } */
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let body: { isRead?: unknown; archived?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const data: { isRead?: boolean; archivedAt?: Date | null } = {};
  if (typeof body.isRead === "boolean") data.isRead = body.isRead;
  if (typeof body.archived === "boolean") data.archivedAt = body.archived ? new Date() : null;
  if (Object.keys(data).length === 0) return badRequest("Nothing to update");
  const res = await prisma.emailReplyEvent.updateMany({ where: { id: params.id, userId: session.sub }, data });
  if (res.count === 0) return notFound("Message not found");
  return jsonResponse({ ok: true });
}
