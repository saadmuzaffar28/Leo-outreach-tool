import { processDueVerificationJobs } from "@/lib/verification/worker";
import { requireCronSecret } from "@/lib/cron-auth";
import { jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * One email-verification tick.
 *
 * NOTE ON THE SIDECAR: locally this worker talks to the self-hosted Go
 * verification service on 127.0.0.1:8099 (PM2 app `leo-verifier`). A
 * serverless function has no loopback sibling, so on Vercel this endpoint only
 * does useful work if EMAIL_VERIFICATION_SERVICE_URL points at a verification
 * service reachable over the public internet.
 *
 * With the sidecar unreachable the engine classifies the failure as retryable,
 * so jobs are retried rather than marked permanent — no data is lost. Set
 * EMAIL_VERIFICATION_ENABLED=false to skip entirely and avoid burning retries.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const started = Date.now();
  try {
    const processed = await processDueVerificationJobs();
    return jsonResponse({ ok: true, tick: "verification", processed, durationMs: Date.now() - started });
  } catch (err) {
    console.error("[cron/verification] tick failed", err);
    return jsonResponse({ ok: false, tick: "verification" }, 500);
  }
}
