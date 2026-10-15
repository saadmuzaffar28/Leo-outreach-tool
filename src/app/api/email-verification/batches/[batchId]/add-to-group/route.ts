import { getSession } from "@/lib/auth";
import { batchAddToGroupSchema } from "@/lib/validation";
import { assertSameOrigin, badRequest, forbidden, jsonResponse, notFound } from "@/lib/http";
import { importEligibleBatchResults } from "@/lib/verification/group-import";
import type { GroupImportTarget } from "@/lib/verification/group-import";

export const runtime = "nodejs";

/**
 * POST /api/email-verification/batches/:batchId/add-to-group
 * Body: { groupId } or { newGroupName }
 *
 * Adds a COMPLETED batch's eligible results (VALID + CATCH_ALL only) to a
 * Lead Group, reusing the existing lead-import semantics: email is the
 * identity, existing leads and group memberships are reused, nothing is
 * deleted or modified, and CATCH_ALL is included intentionally.
 *
 * Error mapping follows the batch endpoints' conventions:
 *   - foreign or unknown batch / group → 404
 *   - pending / running / cancelled / failed batch → 409 (never started)
 *   - no eligible results or invalid group name → 400
 * userId always comes from the session — the body is never trusted.
 */
export async function POST(req: Request, { params }: { params: { batchId: string } }) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const parsed = batchAddToGroupSchema.safeParse(body);
  if (!parsed.success) {
    return badRequest(parsed.error.issues[0]?.message ?? "Invalid request");
  }

  const target: GroupImportTarget = parsed.data.groupId
    ? { groupId: parsed.data.groupId }
    : { newGroupName: parsed.data.newGroupName! };

  const outcome = await importEligibleBatchResults(session.sub, params.batchId, target);
  if (!outcome.ok) {
    switch (outcome.reason) {
      case "batch_not_found":
        return notFound("Batch not found");
      case "group_not_found":
        return notFound("Group not found");
      case "group_name_invalid":
        return badRequest(outcome.message);
      case "no_eligible_leads":
        return badRequest("No eligible leads are available to add to a group");
      case "batch_not_completed":
        return jsonResponse(
          {
            error: `Batch is ${outcome.batchStatus} and cannot be added to a group`,
            batchId: params.batchId,
            status: outcome.batchStatus,
          },
          409,
        );
    }
  }

  return jsonResponse({
    ok: true,
    batchId: params.batchId,
    groupId: outcome.summary.group.id,
    summary: outcome.summary,
  });
}