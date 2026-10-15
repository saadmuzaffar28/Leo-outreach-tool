/**
 * Add a completed verification batch's eligible results to a Lead Group.
 *
 * Eligibility is deliberately narrow and mirrors the batch report exactly:
 * a job qualifies only when it reached a terminal "done" state with a stored
 * EmailVerification result whose status is VALID or CATCH_ALL. CATCH_ALL is
 * included INTENTIONALLY — the mail server accepted every address, so the
 * address is still worth adding to a group for a human to look at. INVALID,
 * RISKY, UNKNOWN and jobs with no completed result are excluded. Excluded
 * rows are never deleted or modified; they stay visible in the report.
 *
 * Lead creation reuses the existing CSV-import semantics, never inventing
 * data:
 *   - email is the identity (`Lead @@unique([userId, email])`);
 *   - an address that already exists is reused, never duplicated;
 *   - the CSV fields captured at batch creation (first/last name, practice,
 *     phone, custom fields) are preserved when present and left null/empty
 *     when absent — there are no "Unknown"/"N/A"/"Test" placeholders;
 *   - group membership is idempotent (`LeadGroup @@unique([groupId, leadId])`),
 *     so a double-click or a repeated import creates no duplicate links.
 *
 * Ownership is session-derived everywhere: foreign or unknown batches and
 * groups are answered as "not found", never trusted from a client id.
 */

import { prisma } from "@/lib/prisma";
import { addLeadsToGroup, checkGroupName, normalizeGroupDescription } from "@/lib/groups";
import type { Prisma } from "@prisma/client";

/** Destination group: an owned group's id, or a brand-new group's name. */
export type GroupImportTarget = { groupId: string } | { newGroupName: string };

export type GroupImportOutcome =
  | { ok: true; summary: BatchGroupImportSummary }
  | { ok: false; reason: "batch_not_found" }
  | { ok: false; reason: "batch_not_completed"; batchStatus: string }
  | { ok: false; reason: "group_not_found" }
  | { ok: false; reason: "group_name_invalid"; message: string }
  | { ok: false; reason: "no_eligible_leads" };

export interface BatchGroupImportSummary {
  batchId: string;
  group: { id: string; name: string };
  /** Eligible leads (VALID + CATCH_ALL) processed. */
  processed: number;
  /** New Lead rows created by this import. */
  added: number;
  /** Eligible leads that already existed — reused, never duplicated. */
  reused: number;
  /** Group memberships created by this import. */
  addedToGroup: number;
  /** Eligible leads that already belonged to the group. */
  alreadyInGroup: number;
  valid: number;
  catchAll: number;
  invalidExcluded: number;
  riskyExcluded: number;
  unknownExcluded: number;
  /** Jobs with no completed result (failed / cancelled / never ran). */
  noResultExcluded: number;
}

interface CapturedRow {
  firstName: string;
  lastName: string | null;
  practiceName: string | null;
  phone: string | null;
  customField1: string | null;
  customField2: string | null;
}

const EMPTY_ROW: CapturedRow = {
  firstName: "",
  lastName: null,
  practiceName: null,
  phone: null,
  customField1: null,
  customField2: null,
};

/** Reads the JSON `source` column back defensively — it is user-uploaded data. */
function readSource(raw: Prisma.JsonValue | null): CapturedRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    firstName: text(o.firstName) ?? "",
    lastName: text(o.lastName),
    practiceName: text(o.practiceName),
    phone: text(o.phone),
    customField1: text(o.customField1),
    customField2: text(o.customField2),
  };
}

export async function importEligibleBatchResults(
  userId: string,
  batchId: string,
  target: GroupImportTarget,
): Promise<GroupImportOutcome> {
  // Ownership is session-derived: foreign and unknown batches are a single
  // "not found" answer, exactly like every other batch endpoint.
  const batch = await prisma.verificationBatch.findFirst({ where: { id: batchId, userId } });
  if (!batch) return { ok: false, reason: "batch_not_found" };

  // Only a completed batch is importable. Pending, running, cancelled and
  // failed batches are rejected up front — this endpoint NEVER starts or
  // restarts verification.
  if (batch.status !== "completed") {
    return { ok: false, reason: "batch_not_completed", batchStatus: batch.status };
  }

  const jobs = await prisma.verificationJob.findMany({
    where: { batchId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { verification: { select: { status: true } } },
  });

  // Bucket every job exactly once. The stored result's status decides; a job
  // with no stored result (failed, cancelled, or one that never ran) is
  // excluded but left untouched.
  const eligible: Array<{ email: string; source: CapturedRow | null }> = [];
  let valid = 0;
  let catchAll = 0;
  let invalid = 0;
  let risky = 0;
  let unknown = 0;
  let noResult = 0;
  for (const job of jobs) {
    const status = job.verification?.status;
    if (status === "VALID") {
      valid += 1;
      eligible.push({ email: job.normalizedEmail, source: readSource(job.source) });
    } else if (status === "CATCH_ALL") {
      catchAll += 1;
      eligible.push({ email: job.normalizedEmail, source: readSource(job.source) });
    } else if (status === "INVALID") {
      invalid += 1;
    } else if (status === "RISKY") {
      risky += 1;
    } else if (status === "UNKNOWN") {
      unknown += 1;
    } else {
      noResult += 1;
    }
  }

  if (eligible.length === 0) return { ok: false, reason: "no_eligible_leads" };

  // Resolve the destination group: an owned group, or a validated new one.
  // The name check reuses the create/rename routes' rules (trim, cap,
  // case-insensitive clash against the user's own groups).
  let group: { id: string; name: string };
  if ("groupId" in target) {
    const found = await prisma.group.findFirst({ where: { id: target.groupId, userId } });
    if (!found) return { ok: false, reason: "group_not_found" };
    group = { id: found.id, name: found.name };
  } else {
    const existingNames = (
      await prisma.group.findMany({ where: { userId }, select: { name: true } })
    ).map((g) => g.name);
    const check = checkGroupName(target.newGroupName, existingNames);
    if (!check.ok) return { ok: false, reason: "group_name_invalid", message: check.message! };
    const created = await prisma.group.create({
      data: { userId, name: check.value, description: normalizeGroupDescription(null) },
    });
    group = { id: created.id, name: created.name };
  }

  // One lead per eligible address. First occurrence wins for the captured
  // CSV fields — the same rule the CSV importer uses.
  const wantedEmails = Array.from(new Set(eligible.map((e) => e.email)));
  const captureByEmail = new Map<string, CapturedRow>();
  for (const e of eligible) {
    if (!captureByEmail.has(e.email)) captureByEmail.set(e.email, e.source ?? EMPTY_ROW);
  }

  const existing = await prisma.lead.findMany({
    where: { userId, email: { in: wantedEmails } },
    select: { id: true, email: true },
  });
  const byEmail = new Map(existing.map((l) => [l.email.toLowerCase(), l.id]));
  const missing = wantedEmails.filter((email) => !byEmail.has(email));

  if (missing.length > 0) {
    await prisma.lead.createMany({
      data: missing.map((email) => {
        const row = captureByEmail.get(email)!;
        return {
          userId,
          firstName: row.firstName,
          lastName: row.lastName,
          email,
          practiceName: row.practiceName,
          phone: row.phone,
          customField1: row.customField1,
          customField2: row.customField2,
        };
      }),
      // The [userId, email] unique constraint is the real guarantee; this
      // only makes a racing double-click harmless instead of loud.
      skipDuplicates: true,
    });
  }

  // Re-read so group links always use real ids, including any a concurrent
  // request just created. Membership creation is itself idempotent
  // ([groupId, leadId] is unique), so a repeated import adds nothing twice.
  const persisted = await prisma.lead.findMany({
    where: { userId, email: { in: wantedEmails } },
    select: { id: true },
  });
  const link = await addLeadsToGroup(group.id, persisted.map((l) => l.id));

  return {
    ok: true,
    summary: {
      batchId,
      group,
      processed: wantedEmails.length,
      added: missing.length,
      reused: wantedEmails.length - missing.length,
      addedToGroup: link.added,
      alreadyInGroup: link.alreadyPresent,
      valid,
      catchAll,
      invalidExcluded: invalid,
      riskyExcluded: risky,
      unknownExcluded: unknown,
      noResultExcluded: noResult,
    },
  };
}