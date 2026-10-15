import { recordOpen, TRANSPARENT_GIF } from "@/lib/analytics/opens";

/**
 * Public open-tracking pixel.
 *
 * SECURITY / PRIVACY:
 *  - The token is a 192-bit random value, not an email address or a sequential
 *    id, so the URL reveals nothing and cannot be guessed.
 *  - The endpoint returns ONLY a 1x1 transparent GIF — never campaign data,
 *    never recipient data, never analytics. There is nothing to enumerate.
 *  - No cookies are set, no content is stored; only the deduped open event
 *    (kind + requester HMAC) is persisted, and only if the token belongs to a
 *    tracking-enabled campaign.
 *  - no-store so each render pass is an observable request (and thus subject
 *    to the documented dedupe policy rather than being silently cached).
 */
export async function GET(
  req: Request,
  { params }: { params: { trackingId: string } },
): Promise<Response> {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    null;
  // Follow-up step, when this pixel came from a follow-up (absent/0 = initial).
  const stepRaw = Number(new URL(req.url).searchParams.get("s") ?? "0");
  const step = Number.isInteger(stepRaw) && stepRaw > 0 ? stepRaw : 0;
  await recordOpen(
    params.trackingId,
    {
      userAgent: req.headers.get("user-agent"),
      ip,
    },
    step,
  );

  return new Response(TRANSPARENT_GIF, {
    headers: {
      "Content-Type": "image/gif",
      "Content-Length": String(TRANSPARENT_GIF.length),
      "Cache-Control": "no-store, no-transform, private",
      "X-Content-Type-Options": "nosniff",
    },
  });
}