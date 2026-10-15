/**
 * Tracking-domain health probe.
 *
 * A stable, side-effect-free endpoint used to verify from the outside that a
 * configured tracking subdomain (TRACKING_DOMAIN) actually resolves to this
 * application and serves HTTPS. The `x-leo-tracking` header is what the DNS
 * checker looks for to distinguish "HTTPS answered" from "this is our app".
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      "x-leo-tracking": "1",
      "Cache-Control": "no-store",
    },
  });
}

export const HEAD = GET;
