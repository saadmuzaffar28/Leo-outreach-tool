import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Update = {
  email: string;
  firstName?: string;
  lastName?: string | null;
  practiceName?: string | null;
  customField1?: string | null;
  customField2?: string | null;
};

const clean = (v: unknown, max: number): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\r\n]+/g, " ").trim();
  return t.slice(0, max);
};

/**
 * POST /api/leads/bulk-update
 * Body: { updates: [{ email, firstName?, lastName?, practiceName?, customField1?, customField2? }] }
 *
 * Corrects contact fields by email (e.g. the greeting name when an address
 * belongs to someone other than the practice owner). Up to 2,000 per call.
 * Pending campaign recipients read the lead at send time, so unsent emails
 * pick the change up.
 */
export async function POST(req: Request) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();
  let body: { updates?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (!Array.isArray(body.updates) || body.updates.length === 0) return badRequest("updates must be a non-empty array");
  if (body.updates.length > 2000) return badRequest("At most 2,000 updates per call");

  let updated = 0;
  let missing = 0;
  for (const raw of body.updates as Array<Record<string, unknown>>) {
    const email = typeof raw?.email === "string" ? raw.email.trim().toLowerCase() : "";
    if (!email) continue;
    const u: Update = { email };
    const data: Record<string, string | null> = {};
    const first = clean(raw.firstName, 80);
    if (typeof first === "string") data.firstName = first; // firstName is required: never null
    for (const [k, max] of [["lastName", 80], ["practiceName", 200], ["customField1", 500], ["customField2", 500]] as const) {
      const v = clean(raw[k], max);
      if (v !== undefined) data[k] = v || null;
    }
    void u;
    if (Object.keys(data).length === 0) continue;
    const res = await prisma.lead.updateMany({
      where: { userId: session.sub, email: { equals: email, mode: "insensitive" } },
      data,
    });
    if (res.count > 0) updated += res.count;
    else missing++;
  }
  return jsonResponse({ updated, missing });
}
