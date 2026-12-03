import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { getDashboardStats, getSendDashboard } from "@/lib/stats";
import {
  PageHeader,
  StatCard,
  Card,
  CardHeader,
  StatusBadge,
  ButtonLink,
  EmptyState,
  Alert,
  Avatar,
  Progress,
} from "@/components/ui";
import { Icon } from "@/components/icons";

export default async function DashboardPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  const stats = await getDashboardStats(session.sub);
  const send = await getSendDashboard(session.sub);

  const todaySent = send.usage.reduce((a, u) => a + u.messagesSent, 0);
  const anyQuotaPaused = send.usage.some((u) => u.quotaPaused);
  const capacity = send.usage.length * send.settings.dailySendLimit;
  const utilisation = capacity > 0 ? (todaySent / capacity) * 100 : 0;

  return (
    <div>
      <PageHeader
        title="Dashboard"
        description="Overview of your outreach program"
        actions={<ButtonLink href="/campaigns/new">New campaign</ButtonLink>}
      />

      {send.settings.sendMode === "test" ? (
        <div className="mb-5">
          <Alert kind="error">
            TEST MODE is ON — the worker simulates sends and never calls Gmail. Switch to “live”
            in Settings to send real email.
          </Alert>
        </div>
      ) : null}

      {anyQuotaPaused ? (
        <div className="mb-5">
          <Alert kind="warning">
            A connected account is temporarily paused by Gmail rate limiting. The worker is
            retrying automatically.
          </Alert>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard label="Mailboxes" value={stats.accountCount} icon="mailboxes" />
        <StatCard label="Leads" value={stats.leadCount.toLocaleString()} icon="leads" />
        <StatCard
          label="Active campaigns"
          value={stats.activeCampaigns}
          icon="campaigns"
          accent
        />
        <StatCard label="Emails sent" value={stats.emailsSent.toLocaleString()} icon="send" />
        <StatCard label="Pending" value={stats.emailsPending.toLocaleString()} icon="clock" />
        <StatCard label="Suppressed" value={stats.suppressed.toLocaleString()} icon="shield" />
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <Card>
            <CardHeader
              title="Sending limits"
              description="Today's sends against each mailbox's daily allowance"
              actions={
                <Link
                  href="/settings"
                  className="inline-flex items-center gap-1 text-[13px] font-semibold text-brand-600 hover:text-brand-700"
                >
                  Change limits
                  <Icon name="chevronRight" className="h-3.5 w-3.5" />
                </Link>
              }
            />
            <div className="px-2 py-2">
              {send.usage.length === 0 ? (
                <EmptyState
                  icon="mailboxes"
                  title="No sending mailboxes yet"
                  description="Connect a Gmail account in Settings to enable sending."
                  action={<ButtonLink href="/settings" variant="secondary">Open settings</ButtonLink>}
                />
              ) : (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Mailbox</th>
                      <th className="w-[38%]">Today</th>
                      <th className="text-right">Sent</th>
                      <th className="text-right">Failed</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {send.usage.map((u) => {
                      const remaining = Math.max(0, send.settings.dailySendLimit - u.messagesSent);
                      const pct = (u.messagesSent / send.settings.dailySendLimit) * 100;
                      return (
                        <tr key={u.accountId}>
                          <td>
                            <div className="flex items-center gap-2.5">
                              <Avatar email={u.email} size="sm" />
                              <span className="font-medium text-slate-800">{u.email}</span>
                            </div>
                          </td>
                          <td>
                            <div className="flex items-center gap-2">
                              <Progress
                                value={pct}
                                tone={remaining === 0 ? "amber" : "brand"}
                                label={`${u.email} daily usage`}
                              />
                              <span className="w-11 shrink-0 text-right text-[12px] tabular-nums text-slate-500">
                                {Math.round(pct)}%
                              </span>
                            </div>
                          </td>
                          <td className="text-right font-medium tabular-nums text-slate-800">
                            {u.messagesSent}
                            <span className="text-slate-400"> / {send.settings.dailySendLimit}</span>
                          </td>
                          <td className="text-right tabular-nums">
                            <span className={u.messagesFailed > 0 ? "text-red-600" : "text-slate-400"}>
                              {u.messagesFailed}
                            </span>
                          </td>
                          <td>
                            {u.quotaPaused ? (
                              <span
                                className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700 ring-1 ring-inset ring-amber-200"
                                title={
                                  u.quotaPausedUntil
                                    ? `Retrying until ${u.quotaPausedUntil.toLocaleTimeString()}`
                                    : "Retrying automatically"
                                }
                              >
                                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                                Rate-limited
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                Sending
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </Card>
        </div>

        <div className="space-y-5">
          <Card className="p-5">
            <div className="flex items-center justify-between">
              <p className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">
                Today
              </p>
              <Icon name="chart" className="h-4 w-4 text-slate-400" />
            </div>
            <p className="mt-2 text-[34px] font-bold leading-none tracking-tight text-slate-900 tabular-nums">
              {todaySent}
              <span className="ml-1 text-[15px] font-semibold text-slate-400">/ {capacity}</span>
            </p>
            <div className="mt-3">
              <Progress value={utilisation} label="Today's sending capacity used" />
            </div>
            <p className="mt-2 text-[12px] text-slate-500">
              {utilisation >= 100
                ? "All mailboxes are at their daily limit."
                : `${Math.round(utilisation)}% of today's capacity used across ${send.usage.length} mailbox${send.usage.length === 1 ? "" : "es"}.`}
            </p>

            <dl className="mt-4 space-y-2 border-t border-slate-100 pt-3 text-[12.5px]">
              <div className="flex items-center justify-between">
                <dt className="text-slate-500">Effective rate</dt>
                <dd className="font-semibold tabular-nums text-slate-800">
                  ~{send.settings.effectivePerMinute}/min
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-slate-500">Minimum delay</dt>
                <dd className="font-semibold tabular-nums text-slate-800">
                  {send.settings.minDelaySeconds}s
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-slate-500">Max retries</dt>
                <dd className="font-semibold tabular-nums text-slate-800">
                  {send.settings.maxRetryAttempts}
                </dd>
              </div>
            </dl>
          </Card>
        </div>
      </div>

      <div className="mt-5">
        <Card>
          <CardHeader
            title="Campaign performance"
            description="Recent campaigns and their delivery progress"
            actions={
              <Link
                href="/campaigns"
                className="inline-flex items-center gap-1 text-[13px] font-semibold text-brand-600 hover:text-brand-700"
              >
                All campaigns
                <Icon name="chevronRight" className="h-3.5 w-3.5" />
              </Link>
            }
          />
          {stats.campaigns.length === 0 ? (
            <EmptyState
              icon="campaigns"
              title="No campaigns yet"
              description="Create your first campaign to start sending outreach."
              action={<ButtonLink href="/campaigns/new">Create campaign</ButtonLink>}
            />
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Status</th>
                  <th className="w-[26%]">Progress</th>
                  <th className="text-right">Total</th>
                  <th className="text-right">Sent</th>
                  <th className="text-right">Failed</th>
                  <th className="text-right">Skipped</th>
                  <th className="text-right">Remaining</th>
                  <th className="text-right">Open</th>
                </tr>
              </thead>
              <tbody>
                {stats.campaigns.map((c) => {
                  const done = c.sent + c.failed + c.skipped;
                  const pct = c.total > 0 ? (done / c.total) * 100 : 0;
                  return (
                    <tr key={c.id}>
                      <td className="font-medium text-slate-900">{c.name}</td>
                      <td>
                        <StatusBadge status={c.status} />
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <Progress value={pct} label={`${c.name} progress`} />
                          <span className="w-9 shrink-0 text-right text-[11.5px] tabular-nums text-slate-500">
                            {Math.round(pct)}%
                          </span>
                        </div>
                      </td>
                      <td className="text-right tabular-nums text-slate-600">{c.total}</td>
                      <td className="text-right font-medium tabular-nums text-emerald-600">
                        {c.sent}
                      </td>
                      <td className="text-right tabular-nums">
                        <span className={c.failed > 0 ? "text-red-600" : "text-slate-400"}>
                          {c.failed}
                        </span>
                      </td>
                      <td className="text-right tabular-nums text-slate-500">{c.skipped}</td>
                      <td className="text-right tabular-nums text-slate-600">{c.remaining}</td>
                      <td className="text-right">
                        <Link
                          href={`/campaigns/${c.id}`}
                          className="inline-flex items-center gap-1 font-semibold text-brand-600 hover:text-brand-700"
                        >
                          View
                          <Icon name="chevronRight" className="h-3.5 w-3.5" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}
