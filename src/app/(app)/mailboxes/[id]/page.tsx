import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader, Card, CardHeader, EmptyState, Alert, ButtonLink, StatusBadge } from "@/components/ui";
import { HealthBadge, HealthReasons } from "@/components/analytics/health-badge";
import { getMailboxHealthDetail, getMailboxActivity, type MailboxKind } from "@/lib/analytics/mailbox-health";
import { dnsStatusLabel } from "@/lib/analytics/dns";

export const dynamic = "force-dynamic";

type SearchParams = { kind?: string; range?: string; campaign?: string };

const RANGES = [
  { key: "7", label: "Last 7 days", days: 7 },
  { key: "30", label: "Last 30 days", days: 30 },
  { key: "90", label: "Last 90 days", days: 90 },
] as const;

function normalizeKind(kind: string | undefined): MailboxKind {
  return kind === "gmail" || kind === "microsoft" ? kind : "smtp";
}

export default async function MailboxDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: SearchParams;
}) {
  const session = await getSession();
  if (!session) redirect("/login");

  const kind = normalizeKind(searchParams.kind);
  const range = RANGES.find((r) => r.key === searchParams.range) ?? RANGES[1];
  const since = new Date(Date.now() - range.days * 86_400_000);
  const campaignId = searchParams.campaign?.trim() || null;

  const row = await getMailboxHealthDetail({ userId: session.sub, mailboxId: params.id, since });
  // Ownership: a mailbox id that is not one of this user's returns null.
  if (!row || row.kind !== kind) notFound();

  const [activity, campaigns] = await Promise.all([
    getMailboxActivity({ userId: session.sub, mailboxId: params.id, kind, since, campaignId }),
    prisma.campaign.findMany({
      where: { userId: session.sub },
      select: { id: true, name: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  ]);

  const maxTrend = activity.trend.reduce((m, t) => Math.max(m, t.opens, t.replies, t.bounces), 0) || 1;

  return (
    <div>
      <PageHeader
        title={row.email}
        description={`${row.kind === "smtp" ? "SMTP" : row.kind === "gmail" ? "Gmail" : "Outlook"} · ${row.domain}`}
        actions={<ButtonLink href="/mailboxes" variant="secondary">← All mailboxes</ButtonLink>}
      />

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <HealthBadge health={row.health} />
        <span className="text-sm text-slate-500">
          Connection: <span className="font-medium text-slate-700">{row.connection}</span>
        </span>
        <span className="text-sm text-slate-500">
          Last send:{" "}
          <span className="font-medium text-slate-700">{row.lastSend ? row.lastSend.toLocaleString() : "—"}</span>
        </span>
        <span className="text-sm text-slate-500">
          Last inbound sync:{" "}
          <span className="font-medium text-slate-700">
            {row.lastInboundSync ? row.lastInboundSync.toLocaleString() : row.syncState === "unavailable" ? "Unavailable" : "Never synced"}
          </span>
        </span>
        {row.syncState === "error" ? <StatusBadge status="failed" /> : null}
      </div>

      <div className="mb-4">
        <Alert kind={row.health.level === "poor" ? "error" : "info"}>
          <strong>What this score is.</strong> A documented heuristic over this app&apos;s own telemetry and public DNS —
          explainable deductions are listed below. It is not a provider reputation score, and receivers neutralise a
          perfect score with shared IP pools, tenant policy and spam-trap scoring this tool cannot see.
          <HealthReasons health={row.health} />
        </Alert>
      </div>

      {row.replySyncNote ? (
        <div className="mb-6">
          <Alert kind="info">{row.replySyncNote}</Alert>
        </div>
      ) : null}

      <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-4">
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-slate-900">{row.signals.accepted}</p>
          <p className="text-xs text-slate-500">Accepted sends</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-red-600">
            {row.signals.hardBounces + row.signals.softBounces + row.signals.otherBounces}
          </p>
          <p className="text-xs text-slate-500">
            Bounces ({row.signals.hardBounces} hard / {row.signals.softBounces} soft)
          </p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-slate-900">{row.signals.sendFailures}</p>
          <p className="text-xs text-slate-500">Send failures</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-emerald-600">{row.opens.unique}</p>
          <p className="text-xs text-slate-500">Unique opens ({row.opens.total} total)</p>
        </Card>
      </div>

      <Card className="mb-8">
        <CardHeader
          title="DNS authentication"
          description="Read-only public lookups — this tool never creates or changes DNS records"
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-6 py-3">Record</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Detail</th>
                <th className="px-4 py-3">If it fails</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {row.signals.dnsChecks.map((c) => (
                <tr key={c.record}>
                  <td className="px-6 py-3 font-medium text-slate-700">{c.record}</td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        c.status === "ok"
                          ? "text-emerald-700"
                          : c.status === "fail"
                            ? "text-red-600"
                            : "text-slate-500"
                      }
                    >
                      {dnsStatusLabel(c.status)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-600">{c.detail}</td>
                  <td className="px-4 py-3 text-xs text-slate-500">{c.status === "ok" ? "—" : c.remediation}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="px-6 py-3 text-xs text-slate-400">
          DNS records alone do not guarantee deliverability: they cannot see tenant sender policies, third-party relays
          or subdomain alignment choices.
        </p>
      </Card>

      <Card className="mb-8">
        <CardHeader title="Activity trend" description={`Recorded events per day over the last ${range.days} days`} />
        {activity.trend.length === 0 ? (
          <EmptyState title="No recorded activity" description="No opens, replies or bounces recorded in this window." />
        ) : (
          <div className="overflow-x-auto px-6 py-4">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="py-2">Day</th>
                  <th className="py-2">Opens</th>
                  <th className="py-2">Replies</th>
                  <th className="py-2">Bounces</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {activity.trend.map((t) => (
                  <tr key={t.date}>
                    <td className="py-2 text-slate-600">{t.date}</td>
                    <td className="py-2">
                      <span className="flex items-center gap-2">
                        <span className="inline-block h-2 rounded bg-emerald-400" style={{ width: `${(t.opens / maxTrend) * 120}px` }} />
                        <span className="text-slate-500">{t.opens}</span>
                      </span>
                    </td>
                    <td className="py-2 text-slate-500">{t.replies}</td>
                    <td className="py-2 text-slate-500">{t.bounces}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <form method="GET" className="mb-6 flex flex-wrap items-end gap-3">
        <input type="hidden" name="kind" value={kind} />
        <div>
          <label htmlFor="range" className="mb-1.5 block text-sm font-medium text-slate-700">Date range</label>
          <select id="range" name="range" defaultValue={range.key} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            {RANGES.map((r) => (
              <option key={r.key} value={r.key}>{r.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="campaign" className="mb-1.5 block text-sm font-medium text-slate-700">Campaign</label>
          <select id="campaign" name="campaign" defaultValue={campaignId ?? ""} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            <option value="">All campaigns</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <button type="submit" className="rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-brand-700">
          Apply
        </button>
        {campaignId ? (
          <Link href={`/mailboxes/${params.id}?kind=${kind}&range=${range.key}`} className="text-sm text-slate-500 hover:underline">
            Clear
          </Link>
        ) : null}
      </form>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader title="Recent opens" />
          {activity.opens.length === 0 ? (
            <EmptyState title="No recorded opens" description="No pixel requests in this window." />
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {activity.opens.map((o, i) => (
                <li key={i} className="flex items-center justify-between gap-2 px-6 py-2.5">
                  <span className="truncate text-slate-600">{o.recipient ?? "—"}</span>
                  <span className="flex items-center gap-2 whitespace-nowrap text-xs text-slate-400">
                    <span className={o.kind === "human" ? "text-emerald-600" : o.kind === "automated" ? "text-amber-600" : "text-slate-400"}>
                      {o.kind}
                    </span>
                    {o.at.toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title="Recent replies" />
          {row.kind === "microsoft" ? (
            <EmptyState title="Unavailable" description="Microsoft reply sync is not configured (no Mail.Read scope)." />
          ) : activity.replies.length === 0 ? (
            <EmptyState title="Reply synchronization not configured or no replies" description="No attributed replies in this window." />
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {activity.replies.map((r, i) => (
                <li key={i} className="px-6 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-slate-600">{r.sender}</span>
                    <span className={`text-xs ${r.matched ? "text-emerald-600" : "text-amber-600"}`}>
                      {r.matched ? "matched" : "needs review"}
                    </span>
                  </div>
                  {r.subject ? <span className="block truncate text-xs text-slate-400">{r.subject}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title="Recent bounces" />
          {activity.bounces.length === 0 ? (
            <EmptyState title="No recorded bounces" description="No server-reported envelope rejections in this window." />
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {activity.bounces.map((b, i) => (
                <li key={i} className="flex items-center justify-between gap-2 px-6 py-2.5">
                  <span className="text-slate-600 capitalize">{b.kind}</span>
                  <span className="flex items-center gap-2 text-xs text-slate-400">
                    {b.code ? <code className="rounded bg-slate-100 px-1">{b.code}</code> : null}
                    {b.at.toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
