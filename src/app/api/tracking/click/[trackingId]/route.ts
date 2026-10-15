import {
  decodeDestination,
  isSafeDestination,
  recordClick,
  verifyClickSignatureForStep,
} from "@/lib/analytics/clicks";

/**
 * Public link-tracking redirect.
 *
 * SECURITY:
 *  - The URL is only followed when its HMAC signature validates against
 *    SESSION_SECRET AND the destination is an absolute http(s) URL. Without a
 *    valid signature the endpoint is a hard 400, so we are not an open redirect
 *    and cannot be pointed at arbitrary (or internal) hosts by a third party.
 *  - The response is a 302 with `no-store` and `Referrer-Policy: no-referrer`,
 *    so the destination never learns where the click came from.
 *  - Invalid/unknown tokens still receive a 400 (not an error page that leaks
 *    whether a token exists) and analytics failures never break the redirect.
 */
export async function GET(
  req: Request,
  { params }: { params: { trackingId: string } },
): Promise<Response> {
  const url = new URL(req.url);
  const destination = decodeDestination(url.searchParams.get("u"));
  const signature = url.searchParams.get("s") ?? "";
  const stepRaw = Number(url.searchParams.get("st") ?? "0");
  const step = Number.isInteger(stepRaw) && stepRaw > 0 ? stepRaw : 0;

  if (
    !destination ||
    !isSafeDestination(destination) ||
    !verifyClickSignatureForStep(params.trackingId, destination, signature, step)
  ) {
    return new Response("Invalid or expired tracking link.", {
      status: 400,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    null;
  // Best-effort ingestion — a storage failure must never block the user's click.
  await recordClick(
    params.trackingId,
    destination,
    {
      userAgent: req.headers.get("user-agent"),
      ip,
    },
    step,
  ).catch(() => undefined);

  return new Response(null, {
    status: 302,
    headers: {
      Location: destination,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
