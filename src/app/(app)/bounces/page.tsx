import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { PageHeader, Card, CardHeader, EmptyState } from "@/components/ui";
import {
  BOUNCE_GUARD_DAYS,
  BOUNCE_GUARD_MIN_SENT,
  BOUNCE_GUARD_RATE,
  BOUNCE_WARN_RATE,
  listBounces,
  mailboxBounceStats,
} from "@/lib/bounce-report";

export const dynamic = "force-dynamic";

const pct = (r: number) => `${(r * 100).toFixed(1)}%`;

export default async function BouncesPage({ searchParams }: { searchParams: { days?: string } }) {
  const session = await getSession();
  if (!session) redirect("/login");
  const days = [7, 30, 90].includes(Number(searchParams.days)) ? Number(searchParams.days) : 7;
  const [stats, rows] = await Promise.all([mailboxBounceStats(session.sub, days), listBounces(session.sub, days)]);
  const totalSent = stats.reduce((a, s) => a + s.sent, 0);
  const totalBounced = stats.reduce((a, s) => a + s.bounced, 0);
  const overall = totalSent > 0 ? totalBounced / totalSent : 0;

  return (
    <div>
      <PageHeader
        title="Bounces"
        description="Emails that came back undelivered. Bounced addresses are suppressed automatically and never emailed again."
        actions={
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5">
            {[7, 30, 90].map((d) => (
              <Link
                key={d}
                href={`/bounces?days=${d}`}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${days === d ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}
              >
                {d} days
              </Link>
            ))}
          </div>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-slate-900">{totalSent.toLocaleString()}</p>
          <p className="text-xs text-slate-500">Campaign emails sent</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-red-600">{totalBounced.toLocaleString()}</p>
          <p className="text-xs text-slate-500">Bounced</p>
        </Card>
        <Card className="p-4 text-center">
          <p className={`text-2xl font-bold ${overall > BOUNCE_WARN_RATE ? "text-amber-600" : "text-emerald-600"}`}>{pct(overall)}</p>
          <p className="text-xs text-slate-500">Bounce rate (keep under 2%)</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-2xl font-bold text-slate-900">{stats.filter((s) => s.guarded).length}</p>
          <p className="text-xs text-slate-500">Mailboxes on hold</p>
        </Card>
      </div>

      <Card className="mb-6">
        <CardHeader
          title="By mailbox"
          description={`A mailbox is put on hold automatically when more than ${pct(BOUNCE_GUARD_RATE)} of its last ${BOUNCE_GUARD_DAYS} days of sends bounce (with at least ${BOUNCE_GUARD_MIN_SENT} sent). It resumes on its own once the rate drops.`}
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-6 py-3">Mailbox</th>
                <th className="px-4 py-3">Sent</th>
                <th className="px-4 py-3">Bounced</th>
                <th className="px-4 py-3">Rate</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {stats.map((s) => (
                <tr key={s.mailboxId}>
                  <td className="px-6 py-2.5 text-slate-700">{s.email}</td>
                  <td className="px-4 py-2.5 text-slate-600">{s.sent}</td>
                  <td className="px-4 py-2.5 text-slate-600">{s.bounced}</td>
                  <td className={`px-4 py-2.5 font-medium ${s.rate > BOUNCE_GUARD_RATE ? "text-red-600" : s.rate > BOUNCE_WARN_RATE ? "text-amber-600" : "text-emerald-700"}`}>
                    {pct(s.rate)}
                  </td>
                  <td className="px-4 py-2.5">
                    {s.guarded ? (
                      <span className="rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">On hold (high bounces)</span>
                    ) : s.rate > BOUNCE_WARN_RATE ? (
                      <span className="rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">Watch</span>
                    ) : (
                      <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">Healthy</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <CardHeader title="Bounced addresses" description="Most recent first. Each one is on the suppression list." />
        {rows.length === 0 ? (
          <EmptyState title="No bounces in this window" description="Nothing came back undelivered." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-6 py-3">Address</th>
                  <th className="px-4 py-3">Campaign</th>
                  <th className="px-4 py-3">Sent from</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Code</th>
                  <th className="px-4 py-3">When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="px-6 py-2.5">
                      <div className="text-slate-800">{r.email}</div>
                      {r.name ? <div className="text-xs text-slate-500">{r.name}</div> : null}
                    </td>
                    <td className="px-4 py-2.5">
                      {r.campaignId ? (
                        <Link href={`/campaigns/${r.campaignId}?tab=bounces`} className="text-brand-700 hover:underline">
                          {r.campaignName}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">{r.mailbox ?? "—"}</td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {r.source === "bounce_notice" ? "Bounce notice" : "Refused at send"} · {r.kind}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{r.code ?? "—"}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-slate-500">{new Date(r.at).toLocaleString()}</td>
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
