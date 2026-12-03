import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { assertSameOrigin, badRequest, forbidden, jsonResponse } from "@/lib/http";
import { VERIFICATION_VERSION } from "@/lib/verification/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_ROWS = 5000;
/** Imported results stay usable for re-verification caching this long. */
const IMPORT_TTL_DAYS = 60;

/** Self-hosted verifier statuses → Leo's stored statuses. */
const STATUS_MAP: Record<string, "VALID" | "INVALID" | "CATCH_ALL" | "UNKNOWN"> = {
  valid: "VALID",
  invalid: "INVALID",
  catch_all: "CATCH_ALL",
  unknown: "UNKNOWN",
};

/**
 * POST /api/email-verification/import
 * Body: { results: [{ email, status: valid|invalid|catch_all|unknown, reason? }] }
 *
 * Stores results produced OUTSIDE Leo (the self-hosted SMTP verifier) as
 * EmailVerification rows, overwriting older results for the same address, so
 * a campaign's verification policy can gate on them. Up to 5,000 per call.
 */
export async function POST(req: Request) {
  if (!assertSameOrigin(req)) return forbidden();
  const session = await getSession();
  if (!session) return forbidden();

  let body: { results?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (!Array.isArray(body.results)) return badRequest("results must be an array");
  if (body.results.length > MAX_ROWS) return badRequest(`At most ${MAX_ROWS} results per call`);

  const seen = new Map<string, { email: string; status: string; reason: string | null }>();
  let rejected = 0;
  for (const raw of body.results as Array<Record<string, unknown>>) {
    const email = typeof raw?.email === "string" ? raw.email.trim() : "";
    const status = STATUS_MAP[String(raw?.status ?? "").toLowerCase()];
    if (!email || !email.includes("@") || email.length > 320 || !status) {
      rejected++;
      continue;
    }
    const reason = typeof raw.reason === "string" ? raw.reason.slice(0, 120) : null;
    seen.set(email.toLowerCase(), { email, status, reason });
  }
  const rows = Array.from(seen, ([normalizedEmail, r]) => ({ normalizedEmail, ...r }));
  if (rows.length === 0) return jsonResponse({ imported: 0, rejected });

  const now = new Date();
  const expires = new Date(now.getTime() + IMPORT_TTL_DAYS * 86_400_000);
  // Postgres allows 32,767 bind parameters per statement (16 per row here).
  for (let i = 0; i < rows.length; i += 1000) {
    await upsertBatch(rows.slice(i, i + 1000), session.sub, now, expires);
  }

  return jsonResponse({ imported: rows.length, rejected });
}

async function upsertBatch(
  rows: Array<{ normalizedEmail: string; email: string; status: string; reason: string | null }>,
  userId: string,
  now: Date,
  expires: Date,
) {
  const values = rows.map(
    (r) => Prisma.sql`(${randomUUID()}, ${userId}, ${r.email}, ${r.normalizedEmail}, ${r.status},
      ${r.status === "VALID" ? 90 : r.status === "INVALID" ? 95 : 40},
      true, ${r.status !== "INVALID" || r.reason !== "no_mx"}, ${r.status !== "INVALID" || r.reason !== "no_mx"},
      ${r.status === "VALID" || r.status === "CATCH_ALL"}, ${r.status === "CATCH_ALL"},
      'selfhosted', ${r.reason}, ${VERIFICATION_VERSION}, ${now}, ${expires}, ${now}, ${now})`,
  );

  await prisma.$executeRaw`
    INSERT INTO "EmailVerification" (
      "id", "userId", "email", "normalizedEmail", "status", "confidence",
      "syntaxValid", "domainValid", "mxValid", "smtpReachable", "catchAll",
      "provider", "errorCode", "verificationVersion", "checkedAt", "expiresAt", "createdAt", "updatedAt"
    ) VALUES ${Prisma.join(values)}
    ON CONFLICT ("userId", "normalizedEmail") DO UPDATE SET
      "status" = EXCLUDED."status",
      "confidence" = EXCLUDED."confidence",
      "domainValid" = EXCLUDED."domainValid",
      "mxValid" = EXCLUDED."mxValid",
      "smtpReachable" = EXCLUDED."smtpReachable",
      "catchAll" = EXCLUDED."catchAll",
      "provider" = EXCLUDED."provider",
      "errorCode" = EXCLUDED."errorCode",
      "verificationVersion" = EXCLUDED."verificationVersion",
      "checkedAt" = EXCLUDED."checkedAt",
      "expiresAt" = EXCLUDED."expiresAt",
      "updatedAt" = EXCLUDED."updatedAt"`;
}
