/**
 * "Add eligible batch results to a Lead Group" tests — real Postgres.
 *
 * Same harness as verification-batch.integration.test.ts: session mocked,
 * engine mocked, everything else (validation, transactions, FKs, ownership
 * scoping, unique constraints, refresh counts) real. One test drives the full
 * pipeline through the real batch worker; the rest manufacture terminal
 * batch/job states directly so status coverage stays deterministic and fast.
 *
 * Covered: VALID + CATCH_ALL imported (CATCH_ALL intentionally), INVALID /
 * RISKY / UNKNOWN / FAILED / no-result excluded and untouched, lead reuse by
 * email (no duplicates), membership reuse (no duplicates), new + existing
 * group targets, foreign batch/group denied, pending/running/cancelled
 * rejected, idempotency, zero-eligible, CSV field preservation, and no
 * placeholder values.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/test-db";
import { createUser } from "./helpers/fixtures";
import { normalizeAfterShipResult } from "@/lib/verification/aftership-adapter";
import type { AfterShipPayload } from "@/lib/verification/aftership-adapter";
import type { VerificationResult } from "@/lib/verification/types";
import type { PrismaClient } from "@prisma/client";

const getSession = vi.fn<() => Promise<{ sub: string; email: string } | null>>();
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return { ...actual, getSession };
});

const verifyAndNormalize = vi.fn<
  (email: string) => Promise<
    | { ok: true; result: VerificationResult }
    | { ok: false; errorCode: string; errorMessage: string; retryable: boolean }
  >
>();
vi.mock("@/lib/verification/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/verification/engine")>();
  return { ...actual, verifyAndNormalize };
});

// The start endpoint fires an in-process batch loop; tests kick it only in
// the single end-to-end case, where it is exercised via runBatchWorker
// directly. Spy here so the endpoint's fire-and-forget kick stays inert.
const kickBatchWorker = vi.fn<(batchId: string) => void>();
vi.mock("@/lib/verification/worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/verification/worker")>();
  return { ...actual, kickBatchWorker };
});

let prisma: PrismaClient;
let ownerId: string;
let strangerId: string;

const ORIGIN = "http://localhost:3000"; // == APP_URL in vitest.config.ts

/** Engine result builders pinned to the adapter's status matrix. */
function makeResult(email: string, over: Partial<AfterShipPayload> = {}): VerificationResult {
  const [username, domain] = email.split("@");
  const base: AfterShipPayload = {
    email,
    reachable: "yes",
    syntax: { username, domain, valid: true },
    has_mx_records: true,
    disposable: false,
    role_account: false,
    free: false,
    suggestion: "",
    smtp: { host_exists: true, full_inbox: false, catch_all: false, deliverable: true, disabled: false },
    error: null,
  };
  return normalizeAfterShipResult(email, { ...base, ...over });
}
const validResult = (email: string) => makeResult(email);
const catchAllResult = (email: string) =>
  makeResult(email, { smtp: { host_exists: true, full_inbox: false, catch_all: true, deliverable: false, disabled: false } });
const invalidResult = (email: string) =>
  makeResult(email, { reachable: "no", smtp: { host_exists: true, full_inbox: false, catch_all: false, deliverable: false, disabled: false } });
const riskyResult = (email: string) => makeResult(email, { role_account: true });
const unknownResult = (email: string) =>
  makeResult(email, { reachable: "unknown", smtp: { host_exists: true, full_inbox: false, catch_all: false, deliverable: false, disabled: false } });

type BatchResult = "VALID" | "CATCH_ALL" | "INVALID" | "RISKY" | "UNKNOWN" | "FAILED";

interface SourceRow {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  practiceName?: string | null;
  phone?: string | null;
  customField1?: string | null;
  customField2?: string | null;
}

const json = async (res: Response): Promise<any> => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

function postReq(body: unknown): Request {
  return new Request(ORIGIN, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function authed(sub: string) {
  getSession.mockResolvedValue({ sub, email: "x@test.example" });
}

/** POST /batches — the "Verify File" action. Assumes authed() was called. */
async function createBatch(emails: string[], filename = "leads.csv", rows?: SourceRow[]): Promise<string> {
  const { POST } = await import("@/app/api/email-verification/batches/route");
  const body: Record<string, unknown> = { filename, emails };
  if (rows !== undefined) body.rows = rows;
  const res = await POST(postReq(body));
  expect(res.status).toBe(201);
  return (await json(res)).batchId;
}

async function startBatch(batchId: string): Promise<boolean> {
  const { POST } = await import("@/app/api/email-verification/batches/[batchId]/start/route");
  const body = await json(await POST(postReq({}), { params: { batchId } }));
  expect(body.batch?.status).toBe("running");
  return true;
}

async function addToGroup(batchId: string, body: unknown): Promise<Response> {
  const { POST } = await import("@/app/api/email-verification/batches/[batchId]/add-to-group/route");
  return POST(postReq(body), { params: { batchId } });
}

/**
 * Manufactures the terminal state a completed batch reaches in production:
 * every job done with a stored, linked EmailVerification result (or failed
 * with none), then the running→completed refresh. Fast and deterministic —
 * the single end-to-end test below runs the real worker instead.
 */
async function manufactureCompletedBatch(
  spec: Array<{ email: string; result: BatchResult }>,
  opts: { rows?: SourceRow[]; filename?: string } = {},
): Promise<string> {
  const emails = spec.map((s) => s.email);
  const batchId = await createBatch(emails, opts.filename ?? "leads.csv", opts.rows);
  await startBatch(batchId);

  const jobs = await prisma.verificationJob.findMany({ where: { batchId } });
  expect(jobs).toHaveLength(emails.length);
  for (const job of jobs) {
    const entry = spec.find((s) => s.email.toLowerCase() === job.normalizedEmail)!;
    if (entry.result === "FAILED") {
      await prisma.verificationJob.update({
        where: { id: job.id },
        data: { status: "failed", lastError: "engine unavailable" },
      });
      continue;
    }
    const ev = await prisma.emailVerification.create({
      data: {
        userId: ownerId,
        email: job.email,
        normalizedEmail: job.normalizedEmail,
        status: entry.result,
        confidence: 80,
        catchAll: entry.result === "CATCH_ALL",
        verificationVersion: "test-1",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    await prisma.verificationJob.update({
      where: { id: job.id },
      data: { status: "done", verificationId: ev.id },
    });
  }

  const { refreshBatch } = await import("@/lib/verification/batch");
  const fresh = await refreshBatch(batchId);
  expect(fresh?.status).toBe("completed");
  return batchId;
}

async function createOwnedGroup(name: string): Promise<{ id: string; name: string }> {
  return prisma.group.create({ data: { userId: ownerId, name } });
}

beforeAll(async () => {
  await startTestDatabase();
  prisma = (await import("@/lib/prisma")).prisma;
  ownerId = (await createUser(prisma, "import-owner@test.example")).id;
  strangerId = (await createUser(prisma, "import-stranger@test.example")).id;
}, 300_000);

afterAll(async () => {
  await stopTestDatabase();
}, 120_000);

beforeEach(async () => {
  getSession.mockReset();
  verifyAndNormalize.mockReset();
  kickBatchWorker.mockReset();
  await prisma.leadGroup.deleteMany({});
  await prisma.lead.deleteMany({});
  await prisma.group.deleteMany({});
  await prisma.verificationJob.deleteMany({});
  await prisma.verificationBatch.deleteMany({});
  await prisma.emailVerification.deleteMany({});
});

// ---------------------------------------------------------------------------

describe("add-to-group — route basics", () => {
  it("refuses unauthenticated callers", async () => {
    getSession.mockResolvedValue(null);
    const res = await addToGroup("any-batch", { newGroupName: "G" });
    expect(res.status).toBe(403);
  });

  it("rejects a foreign origin", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);
    const { POST } = await import("@/app/api/email-verification/batches/[batchId]/add-to-group/route");
    const res = await POST(
      new Request(ORIGIN, {
        method: "POST",
        headers: { origin: "http://evil.test", "content-type": "application/json" },
        body: JSON.stringify({ newGroupName: "G" }),
      }),
      { params: { batchId } },
    );
    expect(res.status).toBe(403);
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });

  it("requires exactly one of groupId or newGroupName", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);
    expect((await addToGroup(batchId, {})).status).toBe(400);
    expect((await addToGroup(batchId, { groupId: "g", newGroupName: "G" })).status).toBe(400);
    // Nothing was created by the rejected requests.
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });

  it("rejects an invalid JSON body", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);
    const { POST } = await import("@/app/api/email-verification/batches/[batchId]/add-to-group/route");
    const req = new Request(ORIGIN, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: "not json",
    });
    expect((await POST(req, { params: { batchId } })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------

describe("eligibility — only VALID and CATCH_ALL are imported, CATCH_ALL intentionally", () => {
  it("imports VALID + CATCH_ALL; excludes INVALID, RISKY, UNKNOWN; leaves them untouched", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([
      { email: "valid@a.com", result: "VALID" },
      { email: "catch@b.com", result: "CATCH_ALL" },
      { email: "invalid@c.com", result: "INVALID" },
      { email: "risky@d.com", result: "RISKY" },
      { email: "unknown@e.com", result: "UNKNOWN" },
    ]);
    const group = await createOwnedGroup("Existing Group");

    const res = await addToGroup(batchId, { groupId: group.id });
    expect(res.status).toBe(200);
    const body = await json(res);

    expect(body.summary).toMatchObject({
      processed: 2,
      added: 2,
      reused: 0,
      addedToGroup: 2,
      alreadyInGroup: 0,
      valid: 1,
      catchAll: 1,
      invalidExcluded: 1,
      riskyExcluded: 1,
      unknownExcluded: 1,
      noResultExcluded: 0,
    });
    expect(body.summary.group).toEqual({ id: group.id, name: "Existing Group" });

    // Only the two eligible addresses became leads and members.
    const leads = await prisma.lead.findMany({ where: { userId: ownerId }, orderBy: { email: "asc" } });
    expect(leads.map((l) => l.email)).toEqual(["catch@b.com", "valid@a.com"]);
    const memberships = await prisma.leadGroup.findMany({ where: { groupId: group.id }, include: { lead: true } });
    expect(memberships.map((m) => m.lead.email).sort()).toEqual(["catch@b.com", "valid@a.com"]);

    // The excluded rows are untouched: still jobs with results, no leads.
    const excluded = await prisma.verificationJob.findMany({
      where: { batchId, normalizedEmail: { in: ["invalid@c.com", "risky@d.com", "unknown@e.com"] } },
    });
    expect(excluded).toHaveLength(3);
    for (const job of excluded) {
      expect(job.status).toBe("done");
      expect(job.verificationId).not.toBeNull();
    }
    expect(await prisma.lead.count({ where: { email: { in: ["invalid@c.com", "risky@d.com", "unknown@e.com"] } } })).toBe(0);
  });

  it("excludes FAILED jobs — no completed result means no lead and no membership", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([
      { email: "ok@a.com", result: "VALID" },
      { email: "dead@b.com", result: "FAILED" },
    ]);
    const group = await createOwnedGroup("G");

    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary).toMatchObject({
      processed: 1,
      added: 1,
      noResultExcluded: 1,
      invalidExcluded: 0,
    });
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(1);
    expect(await prisma.lead.count({ where: { email: "dead@b.com" } })).toBe(0);

    // The failed job is still there, untouched, with nothing linked.
    const job = await prisma.verificationJob.findFirst({ where: { batchId, normalizedEmail: "dead@b.com" } });
    expect(job).toMatchObject({ status: "failed", verificationId: null });
    expect(await prisma.emailVerification.count({ where: { normalizedEmail: "dead@b.com" } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("lead reuse — email is the identity", () => {
  it("reuses an existing lead and never creates a duplicate row", async () => {
    authed(ownerId);
    const existing = await prisma.lead.create({
      data: { userId: ownerId, firstName: "Candice", lastName: "Summerford", email: "valid@a.com" },
    });
    const batchId = await manufactureCompletedBatch([
      { email: "valid@a.com", result: "VALID" },
      { email: "new@b.com", result: "VALID" },
    ]);
    const group = await createOwnedGroup("G");

    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary).toMatchObject({ processed: 2, added: 1, reused: 1, addedToGroup: 2 });

    // Still exactly one lead for the reused address, and it keeps its fields.
    const leads = await prisma.lead.findMany({ where: { userId: ownerId }, orderBy: { email: "asc" } });
    expect(leads).toHaveLength(2);
    const reused = leads.find((l) => l.email === "valid@a.com")!;
    expect(reused.id).toBe(existing.id);
    expect(reused.firstName).toBe("Candice");
    expect(reused.lastName).toBe("Summerford");
    // The import must not have overwritten the existing row.
    expect(reused.practiceName).toBeNull();
  });

  it("never duplicates an existing group membership", async () => {
    authed(ownerId);
    const group = await createOwnedGroup("G");
    const lead = await prisma.lead.create({
      data: { userId: ownerId, firstName: "Already", email: "member@a.com" },
    });
    await prisma.leadGroup.create({ data: { groupId: group.id, leadId: lead.id } });

    const batchId = await manufactureCompletedBatch([{ email: "member@a.com", result: "VALID" }]);
    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary).toMatchObject({
      processed: 1,
      reused: 1,
      addedToGroup: 0,
      alreadyInGroup: 1,
    });
    expect(await prisma.leadGroup.count({ where: { groupId: group.id } })).toBe(1);
  });
});

// ---------------------------------------------------------------------------

describe("target group — new or existing", () => {
  it("creates a new group from newGroupName", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);

    const body = await json(await addToGroup(batchId, { newGroupName: "  COLLAB_REV_BATCH_3  " }));
    expect(body.ok).toBe(true);
    expect(body.summary).toMatchObject({ processed: 1, added: 1, addedToGroup: 1 });
    expect(body.summary.group.name).toBe("COLLAB_REV_BATCH_3"); // trimmed

    const group = await prisma.group.findFirst({ where: { userId: ownerId } });
    expect(group?.name).toBe("COLLAB_REV_BATCH_3");
    expect(await prisma.leadGroup.count({ where: { groupId: group!.id } })).toBe(1);
  });

  it("adds to an existing group by id", async () => {
    authed(ownerId);
    const group = await createOwnedGroup("Existing Group");
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);

    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary.group).toEqual({ id: group.id, name: "Existing Group" });
    expect(await prisma.leadGroup.count({ where: { groupId: group.id } })).toBe(1);
  });

  it("rejects a duplicate new-group name with a clear message", async () => {
    authed(ownerId);
    await createOwnedGroup("Taken");
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);

    const res = await addToGroup(batchId, { newGroupName: "taken" });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(String(body.error)).toContain("already exists");
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });

  it("rejects a group owned by another user (404)", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);
    const foreignGroup = await prisma.group.create({ data: { userId: strangerId, name: "Foreign" } });

    expect((await addToGroup(batchId, { groupId: foreignGroup.id })).status).toBe(404);
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("batch state gates", () => {
  it("rejects a foreign user's batch with 404 and changes nothing", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([{ email: "a@x.com", result: "VALID" }]);
    const ownerGroup = await createOwnedGroup("G");
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);

    authed(strangerId);
    expect((await addToGroup(batchId, { groupId: ownerGroup.id })).status).toBe(404);
    authed(ownerId);
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
    expect(await prisma.leadGroup.count({ where: { groupId: ownerGroup.id } })).toBe(0);
  });

  it("rejects a pending batch with 409", async () => {
    authed(ownerId);
    const batchId = await createBatch(["a@x.com"]);
    const group = await createOwnedGroup("G");

    const res = await addToGroup(batchId, { groupId: group.id });
    expect(res.status).toBe(409);
    expect((await json(res)).status).toBe("pending");
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });

  it("rejects a running batch with 409", async () => {
    authed(ownerId);
    const batchId = await createBatch(["a@x.com"]);
    await startBatch(batchId);
    const group = await createOwnedGroup("G");

    const res = await addToGroup(batchId, { groupId: group.id });
    expect(res.status).toBe(409);
    expect((await json(res)).status).toBe("running");
  });

  it("rejects a cancelled batch with 409", async () => {
    authed(ownerId);
    const batchId = await createBatch(["a@x.com"]);
    await startBatch(batchId);
    const { POST: cancel } = await import("@/app/api/email-verification/batches/[batchId]/cancel/route");
    expect((await cancel(postReq({}), { params: { batchId } })).status).toBe(200);
    const group = await createOwnedGroup("G");

    const res = await addToGroup(batchId, { groupId: group.id });
    expect(res.status).toBe(409);
    expect((await json(res)).status).toBe("cancelled");
  });

  it("rejects a batch that does not exist with 404", async () => {
    authed(ownerId);
    const group = await createOwnedGroup("G");
    expect((await addToGroup("missing-batch", { groupId: group.id })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------

describe("idempotency", () => {
  it("a repeated import creates no duplicate leads or memberships", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([
      { email: "a@x.com", result: "VALID" },
      { email: "b@x.com", result: "CATCH_ALL" },
    ]);
    const group = await createOwnedGroup("G");

    const first = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(first.summary).toMatchObject({ processed: 2, added: 2, addedToGroup: 2 });

    // Second click / second import: nothing duplicated, nothing lost.
    const second = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(second.summary).toMatchObject({
      processed: 2,
      added: 0,
      reused: 2,
      addedToGroup: 0,
      alreadyInGroup: 2,
    });

    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(2);
    expect(await prisma.leadGroup.count({ where: { groupId: group.id } })).toBe(2);
  });
});

// ---------------------------------------------------------------------------

describe("zero eligible and data quality", () => {
  it("returns 400 when nothing in the batch is eligible", async () => {
    authed(ownerId);
    const batchId = await manufactureCompletedBatch([
      { email: "a@x.com", result: "INVALID" },
      { email: "b@x.com", result: "UNKNOWN" },
      { email: "c@x.com", result: "FAILED" },
    ]);
    const group = await createOwnedGroup("G");

    const res = await addToGroup(batchId, { groupId: group.id });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("No eligible leads are available to add to a group");
    expect(await prisma.lead.count({ where: { userId: ownerId } })).toBe(0);
  });

  it("imports email-only leads when no CSV columns were captured — with no placeholders", async () => {
    authed(ownerId);
    // Pasted-list style batch: NO rows were captured at creation.
    const batchId = await manufactureCompletedBatch([{ email: "plain@x.com", result: "VALID" }]);
    const group = await createOwnedGroup("G");

    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary.processed).toBe(1);

    const lead = await prisma.lead.findFirst({ where: { userId: ownerId } });
    expect(lead).toBeDefined();
    if (!lead) return; // satisfies TS after the assertion
    expect(lead.email).toBe("plain@x.com");
    // Empty/null values, never "Unknown", "N/A", or "Test".
    expect(lead.firstName).toBe("");
    expect(lead.lastName).toBeNull();
    expect(lead.practiceName).toBeNull();
    expect(lead.phone).toBeNull();
    expect(lead.customField1).toBeNull();
    expect(lead.customField2).toBeNull();
    const stored = [lead.firstName, lead.lastName, lead.practiceName, lead.phone, lead.customField1, lead.customField2];
    for (const value of stored) {
      if (value !== null) expect(/unknown|n\/a|test/i.test(String(value))).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------

describe("end-to-end through the real batch worker", () => {
  it("runs the full pipeline: CSV upload → verify → completed → import with fields preserved", async () => {
    authed(ownerId);
    const rows: SourceRow[] = [
      { email: "Valid@Ledger.com", firstName: "Candice", lastName: "Summerford", practiceName: "Gardner Family Dentistry", phone: "(334) 821-8755", customField1: "office manager" },
      { email: "catch@hopes.com", firstName: "John", lastName: "Doe", practiceName: "Smith Clinic", phone: "(602) 555-0199" },
      { email: "bad@gone.com", firstName: "Jane", lastName: "Smith" },
    ];
    verifyAndNormalize.mockImplementation(async (email: string) => {
      const key = email.toLowerCase();
      if (key === "valid@ledger.com") return { ok: true, result: validResult(key) };
      if (key === "catch@hopes.com") return { ok: true, result: catchAllResult(key) };
      if (key === "bad@gone.com") return { ok: true, result: invalidResult(key) };
      // Everything else verifies to UNKNOWN (no retries — stored as-is).
      return { ok: true, result: unknownResult(key) };
    });

    // Post the PARSED addresses (as the UI does) — e.g. the four below.
    const { parseEmailList } = await import("@/lib/verification/normalize");
    const parsed = parseEmailList("Valid@Ledger.com\ncatch@hopes.com\nbad@gone.com\nunknown@nohost.com");
    const fileName = "practice_leads.csv";
    const batchId = await createBatch(parsed.emails, fileName, rows);

    await startBatch(batchId);
    const { runBatchWorker } = await import("@/lib/verification/worker");
    expect(await runBatchWorker(batchId)).toBe("completed");

    const group = await createOwnedGroup("COLLAB_REV_BATCH_3");
    const body = await json(await addToGroup(batchId, { groupId: group.id }));
    expect(body.summary).toMatchObject({
      processed: 2,
      added: 2,
      addedToGroup: 2,
      valid: 1,
      catchAll: 1,
      invalidExcluded: 1,
      unknownExcluded: 1,
      noResultExcluded: 0,
    });

    const leads = await prisma.lead.findMany({ where: { userId: ownerId } });
    expect(leads).toHaveLength(2);

    const validLead = leads.find((l) => l.email === "valid@ledger.com")!;
    // CSV fields preserved at upload survive through verification into the Lead.
    expect(validLead.firstName).toBe("Candice");
    expect(validLead.lastName).toBe("Summerford");
    expect(validLead.practiceName).toBe("Gardner Family Dentistry");
    expect(validLead.phone).toBe("(334) 821-8755");
    expect(validLead.customField1).toBe("office manager");

    const catchLead = leads.find((l) => l.email === "catch@hopes.com")!;
    expect(catchLead.firstName).toBe("John");
    expect(catchLead.practiceName).toBe("Smith Clinic");

    expect(await prisma.lead.count({ where: { email: "bad@gone.com" } })).toBe(0);
    expect(await prisma.leadGroup.count({ where: { groupId: group.id } })).toBe(2);
  }, 120_000);
});