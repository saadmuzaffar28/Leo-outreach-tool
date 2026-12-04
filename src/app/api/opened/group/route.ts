import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { addLeadsToGroup, checkGroupName, normalizeGroupDescription } from "@/lib/groups";
import { assertSameOrigin, badRequest, forbidden, jsonResponse } from "@/lib/http";
import { listOpened } from "@/lib/opened";

export const dynamic = "force-dynamic";

/**
 * POST /api/opened/group { name, days?, campaignId?, minOpens? }
 * Saves everyone who opened but has not replied as a lead group, ready for a
 * campaign with a follow-up written for engaged readers.
 */
export async function POST(req: Request) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let body: { name?: unknown; days?: unknown; campaignId?: unknown; minOpens?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const rows = await listOpened(session.sub, {
    days: Number(body.days) || 30,
    campaignId: typeof body.campaignId === "string" && body.campaignId ? body.campaignId : undefined,
    noReplyOnly: true,
    minOpens: Number(body.minOpens) || 1,
  });
  const leadIds = Array.from(new Set(rows.map((r) => r.leadId).filter((v): v is string => Boolean(v))));
  if (leadIds.length === 0) return badRequest("Nobody matches: no opens without a reply in that window");

  const existing = (await prisma.group.findMany({ where: { userId: session.sub }, select: { name: true } })).map((g) => g.name);
  const wanted = typeof body.name === "string" && body.name.trim()
    ? body.name.trim()
    : `Opened, no reply ${new Date().toISOString().slice(0, 10)}`;
  const check = checkGroupName(wanted, existing);
  if (!check.ok) return badRequest(check.message!);
  const group = await prisma.group.create({
    data: { userId: session.sub, name: check.value, description: normalizeGroupDescription("Opened a campaign email but has not replied") },
  });
  const res = await addLeadsToGroup(group.id, leadIds);
  return jsonResponse({ group: { id: group.id, name: group.name }, added: res.added }, 201);
}
