import { timingSafeEqual } from "node:crypto";
import { unauthorized } from "@/lib/http";

/**
 * Token gate for the cron tick endpoints.
 *
 * The tick endpoints run the same work the PM2 workers do locally (campaign
 * sends, warm-up, reply sync). They MUST NOT be callable by a stranger: an
 * unauthenticated caller could force real email to go out, or drain a
 * mailbox's daily budget on a whim.
 *
 * Two ways to present CRON_SECRET, both compared in constant time:
 *
 *   1. `Authorization: Bearer <secret>` — preferred. GitHub Actions and most
 *      cron services that support custom headers use this.
 *   2. `?token=<secret>` query parameter — for simple uptime pingers whose
 *      free tiers cannot set request headers. The secret can therefore appear
 *      in those services' logs and in this app's request logs, which is why it
 *      is the fallback and not the default. Rotating CRON_SECRET in Vercel
 *      invalidates a leaked copy immediately.
 *
 * Returns `null` when authorized, or a 401 Response to send.
 */
export function requireCronSecret(req: Request): Response | null {
  const expected = process.env.CRON_SECRET ?? "";
  if (!expected) {
    // No secret configured: refuse rather than fail open. A missing env var on
    // Vercel would otherwise leave the send pipeline wide open.
    return unauthorized("CRON_SECRET is not configured");
  }

  let provided: string | null = null;

  const header = req.headers.get("authorization") ?? "";
  const scheme = "bearer ";
  if (header.length > scheme.length && header.slice(0, scheme.length).toLowerCase() === scheme) {
    provided = header.slice(scheme.length);
  }

  if (provided === null) {
    const url = new URL(req.url);
    provided = url.searchParams.get("token");
  }

  if (!provided) return unauthorized();

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return unauthorized();
  return timingSafeEqual(a, b) ? null : unauthorized();
}
