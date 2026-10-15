import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/auth";
import { PageHeader, Card, CardHeader, EmptyState, Alert } from "@/components/ui";
import { HealthBadge } from "@/components/analytics/health-badge";
import { listMailboxHealth, type MailboxHealthRow } from "@/lib/analytics/mailbox-health";
import { checkTrackingDomain } from "@/lib/analytics/dns";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

type SearchParams = { range?: string; sort?: string; dir?: string; q?: string };

const RANGES = [
  { key: "7", label: "Last 7 days", days: 7 },
  { key: "30", label: "Last 30 days", days: 30 },
  { key: "90", label: "Last 90 days", days: 90 },
] as const;

const SORTS = ["email", "health", "bounces", "opens", "lastSend"] as const;
type SortKey = (typeof SORTS)[number];

function sinceFor(range: string | undefined): { since: Date; days: number } {
  const found = RANGES.find((r) => r.key === range) ?? RANGES[1];
  return { since: new Date(Date.now() - found.days * 86_400_000), days: found.days };
}

function dnsSummary(row: MailboxHealthRow) {
  const checks = row.signals.dnsChecks;
  if (checks.length === 0) return <span className="text-xs text-slate-400">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {checks.map((c) => {
        const cls =
          c.status === "ok"
            ? "bg-emerald-50 text-emerald-700"
            : c.status === "fail"
              ? "bg-red-50 text-red-700"
              : "bg-slate-100 text-slate-500";
        const mark = c.status === "ok" ? "✓" : c.status === "fail" ? "✕" : "?";
        return (
          <span key={c.record} className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${cls}`} title={c.detail}>
            {c.record} {mark}
          </span>
        );
      })}
    </span>
  );
}

function sortRows(rows: MailboxHealthRow[], sort: SortKey, dir: "asc" | "desc"): MailboxHealthRow[] {
  const mul = dir === "asc" ? 1 : -1;
  const keyOf = (r: MailboxHealthRow): number | string => {
    switch (sort) {
      case "health":
        return r.health.score ?? -1; // unscored sinks to the bottom on desc
      case "bounces":
        return r.signals.hardBounces + r.signals.softBounces + r.signals.otherBounces;
      case "opens":
        return r.opens.unique;
      case "lastSend":
        return r.lastSend ? r.lastSend.getTime() : 0;
      default:
        return r.email.toLowerCase();
    }
  };
  return [...rows].sort((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (typeof ka === "string" || typeof kb === "string") {
      return String(ka).localeCompare(String(kb)) * mul;
    }
    return (ka - kb) * mul;
  });
}

function sortHref(sort: SortKey, current: SortKey, dir: "asc" | "desc", range: string, q: string) {
  const nextDir = current === sort && dir === "desc" ? "asc" : "desc";
  const params = new URLSearchParams({ range, sort, dir: nextDir });
  if (q) params.set("q", q);
  return `/mailboxes?${params.toString()}`;
}

export default async function MailboxesPage({ searchParams }: { searchParams: SearchParams }) {
  const session = await getSession();
  if (!session) redirect("/login");

  const range = RANGES.find((r) => r.key === searchParams.range)?.key ?? "30";
  const sort: SortKey = (SORTS as readonly string[]).includes(searchParams.sort ?? "")
    ? (searchParams.sort as SortKey)
    : "health";
  const dir: "asc" | "desc" = searchParams.dir === "asc" ? "asc" : "desc";
  const q = (searchParams.q ?? "").trim().toLowerCase();

  const { since, days } = sinceFor(range);
  const allRows = await listMailboxHealth({ userId: session.sub, since });
  const filtered = q ? allRows.filter((r) => r.email.toLowerCase().includes(q) || r.domain.includes(q)) : allRows;
  const rows = sortRows(filtered, sort, dir);
  const trackingDomain = await checkTrackingDomain(env.TRACKING_DOMAIN);

  const anyMailbox = allRows.length > 0;
  const header = (key: SortKey, label: string) => (
    <th className="px-4 py-3">
      <Link href={sortHref(key, sort, dir, range, q)} className="inline-flex items-center gap-1 hover:text-slate-700">
        {label}
        {sort === key ? <span className="text-slate-400">{dir === "asc" ? "▲" : "▼"}</span> : null}
      </Link>
    </th>
  );

  return (
    <div>
      <PageHeader
        title="Mailbox health"
        description={`Sending-mailbox telemetry over the last ${days} days`}
      />

      <div className="mb-4">
        <Alert kind="info">
          Health scores are computed from <strong>this app&apos;s own telemetry</strong> (accepted sends, server-reported
          bounces, send failures, sync state) plus public DNS records. This is <strong>not</strong> a provider
          reputation score and not a deliverability guarantee. A mailbox with no errors is never called healthy merely
          because nothing failed — below {env.LEO_MAILBOX_MIN_ATTEMPTS} accepted sends it reads &ldquo;Not enough
          data&rdquo;.
        </Alert>
      </div>

      <Card className="mb-6">
        <CardHeader
          title="Tracking domain"
          description="Custom subdomain used for the open pixel and click redirects (TRACKING_DOMAIN)"
        />
        <div className="px-6 py-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-slate-700">{trackingDomain.domain || "Not configured"}</span>
            {(() => {
              const cls =
                trackingDomain.status === "verified"
                  ? "bg-emerald-50 text-emerald-700"
                  : trackingDomain.status === "misconfigured" || trackingDomain.status === "missing"
                    ? "bg-amber-50 text-amber-700"
                    : "bg-slate-100 text-slate-500";
              const label =
                trackingDomain.status === "verified"
                  ? "Verified"
                  : trackingDomain.status === "misconfigured"
                    ? "Misconfigured"
                    : trackingDomain.status === "missing"
                      ? "Missing record"
                      : trackingDomain.status === "error"
                        ? "Lookup failed"
                        : "Not configured";
              return <span className={`rounded px-2 py-0.5 text-xs font-medium ${cls}`}>{label}</span>;
            })()}
          </div>
          <p className="mt-2 text-slate-500">{trackingDomain.detail}</p>
          <p className="mt-1 text-xs text-slate-400">{trackingDomain.remediation}</p>
          <p className="mt-3 text-xs text-slate-500">
            Configure a <code className="rounded bg-slate-100 px-1 font-mono">CNAME</code> from your tracking subdomain
            to <span className="font-mono">{trackingDomain.expectedTarget ?? "this application's host"}</span>, set{" "}
            <code className="rounded bg-slate-100 px-1 font-mono">TRACKING_DOMAIN</code>, and make sure it serves HTTPS.
            DNS changes are never made by this app — they are yours to apply.
          </p>
        </div>
      </Card>

      <form method="GET" className="mb-6 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="range" className="mb-1.5 block text-sm font-medium text-slate-700">Date range</label>
          <select id="range" name="range" defaultValue={range} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            {RANGES.map((r) => (
              <option key={r.key} value={r.key}>{r.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="q" className="mb-1.5 block text-sm font-medium text-slate-700">Mailbox</label>
          <input
            id="q"
            name="q"
            defaultValue={searchParams.q ?? ""}
            placeholder="email or domain"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          />
        </div>
        <input type="hidden" name="sort" value={sort} />
        <input type="hidden" name="dir" value={dir} />
        <button type="submit" className="rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-brand-700">
          Apply
        </button>
      </form>

      <Card>
        <CardHeader title="Sending mailboxes" description="Click a mailbox for DNS diagnostics, trends and recent events" />
        {!anyMailbox ? (
          <EmptyState
            title="No sending mailboxes"
            description="Connect a Gmail, Outlook or SMTP mailbox in Settings to see its health here."
          />
        ) : rows.length === 0 ? (
          <EmptyState title="No matching mailboxes" description="Adjust the mailbox filter and try again." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                <tr>
                  {header("email", "Mailbox")}
                  <th className="px-4 py-3">Provider</th>
                  <th className="px-4 py-3">Connection</th>
                  {header("health", "Health")}
                  <th className="px-4 py-3">DNS</th>
                  <th className="px-4 py-3">Accepted</th>
                  {header("bounces", "Bounces")}
                  {header("opens", "Opens")}
                  <th className="px-4 py-3">Replies</th>
                  {header("lastSend", "Last send")}
                  <th className="px-4 py-3">Last inbound sync</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={`${r.kind}:${r.mailboxId}`} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <Link href={`/mailboxes/${r.mailboxId}?kind=${r.kind}&range=${range}`} className="font-medium text-brand-600 hover:underline">
                        {r.email}
                      </Link>
                      <span className="block text-xs text-slate-400">{r.domain}</span>
                    </td>
                    <td className="px-4 py-3 capitalize text-slate-600">{r.kind}</td>
                    <td className="px-4 py-3 text-slate-600">{r.connection}</td>
                    <td className="px-4 py-3"><HealthBadge health={r.health} /></td>
                    <td className="px-4 py-3">{dnsSummary(r)}</td>
                    <td className="px-4 py-3 text-slate-600">{r.signals.accepted}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {r.signals.hardBounces + r.signals.softBounces + r.signals.otherBounces}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{r.opens.unique}</td>
                    <td className="px-4 py-3 text-slate-600">{r.replies.matched}</td>
                    <td className="px-4 py-3 text-slate-500">{r.lastSend ? r.lastSend.toLocaleDateString() : "—"}</td>
                    <td className="px-4 py-3 text-slate-500">
                      {r.lastInboundSync ? (
                        r.lastInboundSync.toLocaleString()
                      ) : (
                        <span className="text-xs text-slate-400">
                          {r.syncState === "unavailable" ? "Unavailable" : "Never synced"}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
