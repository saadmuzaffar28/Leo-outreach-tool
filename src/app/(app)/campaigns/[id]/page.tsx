import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { getSession, isOwner } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader, Card, CardHeader, StatusBadge, ButtonLink, EmptyState, Alert } from "@/components/ui";
import { SectionTabs } from "@/components/section-tabs";
import { CampaignActions } from "@/components/campaign-actions";
import { CampaignSendingMailboxes } from "@/components/campaign-sending-mailboxes";
import { CampaignTrackingSettings } from "@/components/campaign-tracking-settings";
import { CampaignFollowUps } from "@/components/campaign-follow-ups";
import { getSendSettings } from "@/lib/settings";
import { campaignTemplateName } from "@/lib/templates";
import { env } from "@/lib/env";
import { getCampaignAnalytics, getCampaignMailboxPerformance } from "@/lib/analytics/campaign-stats";
import type { RecipientStatus } from "@/lib/campaigns";

const KEYS: RecipientStatus[] = ["pending", "sending", "sent", "failed", "skipped"];

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "followups", label: "Follow-ups" },
  { key: "opens", label: "Opens" },
  { key: "replies", label: "Replies" },
  { key: "bounces", label: "Bounces" },
  { key: "failures", label: "Sending failures" },
  { key: "mailboxes", label: "Mailbox performance" },
];

// Tabs that are meaningful to filter by time range (follow-ups show live state).
const RANGE_TABS = new Set(["opens", "replies", "bounces", "failures", "mailboxes"]);

const TAB_KEYS = TABS.map((t) => t.key);

function MetricCard({ value, label, tone = "slate" }: { value: React.ReactNode; label: string; tone?: string }) {
  const color = tone === "emerald" ? "text-emerald-600" : tone === "red" ? "text-red-600" : tone === "amber" ? "text-amber-600" : "text-slate-900";
  return (
    <Card className="p-4 text-center">
      <p className={`text-2xl font-bold ${color}`}>{value}</p>
      <p className="text-xs text-slate-500">{label}</p>
    </Card>
  );
}

export const dynamic = "force-dynamic";

const RANGES = [
  { key: "all", label: "All time", days: 0 },
  { key: "7", label: "Last 7 days", days: 7 },
  { key: "30", label: "Last 30 days", days: 30 },
  { key: "90", label: "Last 90 days", days: 90 },
] as const;

export default async function CampaignDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { tab?: string; range?: string };
}) {
  const session = await getSession();
  if (!session) redirect("/login");

  const campaign = await prisma.campaign.findUnique({
    where: { id: params.id },
    include: {
      template: true,
      googleAccount: true,
      microsoftAccount: true,
      smtpAccount: true,
      recipientGroup: true,
      sendingAccounts: { include: { smtpAccount: true }, orderBy: { position: "asc" } },
    },
  });
  if (!campaign || !isOwner(session, campaign.userId)) notFound();

  const tab = TAB_KEYS.includes(searchParams.tab ?? "") ? searchParams.tab! : "overview";
  const range = RANGES.find((r) => r.key === searchParams.range) ?? RANGES[0];
  const since = range.days > 0 ? new Date(Date.now() - range.days * 86_400_000) : undefined;
  const sinceOpt = since ? { since } : undefined;

  const [counts, recipients, settings, connectedSmtp, analytics, followUpTemplates] = await Promise.all([
    prisma.campaignRecipient.groupBy({
      by: ["status"],
      where: { campaignId: campaign.id },
      _count: { _all: true },
    }),
    prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id },
      orderBy: { createdAt: "asc" },
      include: {
        lead: { select: { firstName: true, lastName: true, practiceName: true } },
        smtpAccount: { select: { email: true } },
      },
    }),
    getSendSettings(session.sub),
    prisma.smtpAccount.findMany({
      where: { userId: session.sub, status: "connected" },
      orderBy: { createdAt: "desc" },
      select: { id: true, email: true },
    }),
    getCampaignAnalytics(campaign.id, session.sub, sinceOpt),
    prisma.emailTemplate.findMany({
      where: { userId: session.sub },
      orderBy: { updatedAt: "desc" },
      select: { id: true, name: true, subject: true, body: true },
    }),
  ]);
  const mailboxPerf = tab === "mailboxes" ? await getCampaignMailboxPerformance(campaign.id, session.sub, sinceOpt) : [];

  // Real (non-automated) opens per recipient, for the message log and the
  // Opens tab's "who opened" list.
  const [openGroups, repliedRows, bounceRows] = await Promise.all([
    prisma.emailOpenEvent.groupBy({
      by: ["recipientId"],
      where: { campaignId: campaign.id, kind: { not: "automated" }, ...(since ? { createdAt: { gte: since } } : {}) },
      _count: { _all: true },
      _max: { createdAt: true },
    }),
    prisma.emailReplyEvent.findMany({
      where: { campaignId: campaign.id, kind: "reply", recipientId: { not: null } },
      select: { recipientId: true },
    }),
    prisma.bounceEvent.findMany({
      where: { campaignId: campaign.id },
      orderBy: { at: "desc" },
      select: { recipientId: true, kind: true, code: true, source: true, at: true },
    }),
  ]);
  const bounceByRecipient = new Map<string, (typeof bounceRows)[number]>();
  for (const b of bounceRows) if (!bounceByRecipient.has(b.recipientId)) bounceByRecipient.set(b.recipientId, b);
  const bouncedRecipientsList = recipients.filter((r) => bounceByRecipient.has(r.id));
  const opensByRecipient = new Map(openGroups.map((g) => [g.recipientId, { count: g._count._all, last: g._max.createdAt }]));
  const repliedSet = new Set(repliedRows.map((r) => r.recipientId));
  const openers = recipients
    .filter((r) => opensByRecipient.has(r.id))
    .map((r) => ({ r, ...opensByRecipient.get(r.id)! }))
    .sort((a, b) => b.count - a.count || (b.last?.getTime() ?? 0) - (a.last?.getTime() ?? 0));

  const stats = KEYS.reduce<Record<string, number>>((acc, k) => {
    acc[k] = counts.find((r) => r.status === k)?._count._all ?? 0;
    return acc;
  }, {});
  const verificationBlocked = recipients.filter((r) =>
    r.lastError?.startsWith("verification_blocked"),
  ).length;
  const recipientTotal = recipients.length;

  const mailboxEmails = campaign.sendingAccounts
    .map((s) => s.smtpAccount?.email ?? null)
    .filter((e): e is string => Boolean(e));
  const senderLabel =
    mailboxEmails.length > 1
      ? `${mailboxEmails.length} sending mailboxes: ${mailboxEmails.join(", ")}`
      : mailboxEmails[0] ?? null;

  const editorMailboxById = new Map<string, string>();
  for (const a of connectedSmtp) editorMailboxById.set(a.id, a.email);
  for (const s of campaign.sendingAccounts) {
    if (!editorMailboxById.has(s.smtpAccountId) && s.smtpAccount?.email) {
      editorMailboxById.set(s.smtpAccountId, s.smtpAccount.email);
    }
  }
  const mailboxesForEditor = Array.from(editorMailboxById.entries()).map(([id, email]) => ({ id, email }));

  const legacySmtpEmail =
    campaign.smtpAccount && !campaign.googleAccount && !campaign.microsoftAccount
      ? campaign.smtpAccount.email
      : null;

  const workerNeeded = campaign.status === "active" && stats["pending"] + stats["sending"] > 0;

  return (
    <div>
      <PageHeader
        title={campaign.name}
        description={`Created ${campaign.createdAt.toLocaleDateString()}`}
        actions={<ButtonLink href="/campaigns" variant="secondary">← All campaigns</ButtonLink>}
      />

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <StatusBadge status={campaign.status} />
        <span className="text-sm text-slate-500">
          {campaign.smtpAccount
            ? mailboxEmails.length > 1
              ? "Sending mailboxes: "
              : "Sending mailbox: "
            : "Sending account: "}
          <span className="font-medium text-slate-700">
            {campaign.smtpAccount
              ? senderLabel ?? campaign.smtpAccount.email
              : campaign.googleAccount?.googleEmail ??
                campaign.microsoftAccount?.microsoftEmail ??
                "No account"}
          </span>
          {campaign.smtpAccount ? " (SMTP)" : campaign.microsoftAccount ? " (Outlook)" : campaign.googleAccount ? " (Gmail)" : null}
        </span>
        <span className="text-sm text-slate-500">
          Verification gate:{" "}
          <span className="font-medium text-slate-700">{campaign.verificationPolicy ?? "OFF"}</span>
          {verificationBlocked > 0 ? (
            <span className="text-xs text-slate-500">
              {" "}— {verificationBlocked}{" "}
              {verificationBlocked === 1 ? "recipient" : "recipients"} skipped by the gate
            </span>
          ) : null}
        </span>
        <span className="text-sm text-slate-500">
          Sender name:{" "}
          <span className="font-medium text-slate-700">{campaign.senderName?.trim() || env.SENDER_NAME}</span>
          {!campaign.senderName ? <span className="text-xs text-slate-400"> (default)</span> : null}
        </span>
        <span className="text-sm text-slate-500">
          Recipients:{" "}
          {campaign.recipientGroup ? (
            <Link
              href={`/leads?tab=email&group=${encodeURIComponent(campaign.recipientGroup.id)}`}
              className="font-medium text-brand-600 hover:underline"
            >
              {campaign.recipientGroup.name}
            </Link>
          ) : (
            <span className="font-medium text-slate-700">All contacts</span>
          )}
          {campaign.status === "draft" && campaign.recipientGroup ? (
            <span className="text-xs text-slate-400"> (membership resolved at start)</span>
          ) : (
            <span className="text-xs text-slate-400">
              {" "}({recipientTotal} {recipientTotal === 1 ? "contact" : "contacts"})
            </span>
          )}
        </span>
        <span className="text-sm text-slate-500">
          Template:{" "}
          {campaign.template ? (
            <Link href={`/templates/${campaign.templateId}`} className="font-medium text-brand-600 hover:underline">
              {campaignTemplateName(campaign)}
            </Link>
          ) : (
            <span className="font-medium text-slate-700">{campaignTemplateName(campaign) ?? "None"}</span>
          )}
          {campaign.templateSnapshot ? <span className="text-xs text-slate-400"> (snapshot saved at start)</span> : null}
        </span>
        <span className="text-sm text-slate-500">
          Open tracking:{" "}
          <span className="font-medium text-slate-700">
            {analytics.openTrackingOn ? "On" : campaign.trackingEnabled ? "Off (global switch)" : "Off"}
          </span>
        </span>
        <span className="text-sm text-slate-500">
          Link tracking:{" "}
          <span className="font-medium text-slate-700">
            {analytics.linkTrackingOn
              ? "On"
              : campaign.linkTrackingEnabled
                ? "Off (global switch)"
                : "Off"}
          </span>
        </span>
      </div>

      {settings.sendMode === "test" ? (
        <div className="mb-6"><Alert kind="error">TEST MODE is ON — the worker simulates sends for this campaign and never calls the email provider.</Alert></div>
      ) : null}

      {campaign.pausedReason && campaign.status === "paused" ? (
        <div className="mb-6"><Alert kind="info">{campaign.pausedReason}</Alert></div>
      ) : null}

      {workerNeeded ? (
        <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          This campaign is active and queued for sending. Start the send worker with{" "}
          <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-xs">npm run worker</code>{" "}
          to begin delivery.
        </div>
      ) : null}

      <SectionTabs
        baseUrl={`/campaigns/${campaign.id}`}
        tabs={TABS}
        active={tab}
        query={{ range: range.key === "all" ? undefined : range.key }}
      />

      {tab !== "overview" && RANGE_TABS.has(tab) ? (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-slate-400">Time range</span>
          {RANGES.map((r) => {
            const isActive = r.key === range.key;
            const href = `/campaigns/${campaign.id}?tab=${tab}${r.key === "all" ? "" : `&range=${r.key}`}`;
            return (
              <Link
                key={r.key}
                href={href}
                aria-current={isActive ? "true" : undefined}
                className={
                  isActive
                    ? "rounded-full bg-brand-600 px-3 py-1 text-xs font-semibold text-white"
                    : "rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
                }
              >
                {r.label}
              </Link>
            );
          })}
          <span className="ml-1 text-xs text-slate-400">
            Recipient/send counts are lifetime; opens, clicks, replies and bounces respect the range.
          </span>
        </div>
      ) : null}

      {tab === "overview" ? (
        <>
          <Card className="mb-6">
            <CardHeader title="Campaign control" description="Start, pause, resume or stop the campaign" />
            <div className="px-6 py-4">
              <CampaignActions campaignId={campaign.id} status={campaign.status} />
            </div>
          </Card>

          <Card className="mb-6">
            <CardHeader
              title="Tracking"
              description="Open and link tracking for this campaign — applies to sends from the next worker tick"
            />
            <CampaignTrackingSettings
              campaignId={campaign.id}
              trackingEnabled={campaign.trackingEnabled}
              linkTrackingEnabled={campaign.linkTrackingEnabled}
              globalOpen={env.OPEN_TRACKING_ENABLED}
              globalLink={env.LINK_TRACKING_ENABLED}
              hasTokens={recipients.some((r) => Boolean(r.trackingId))}
            />
          </Card>

          {(campaign.status === "draft" || campaign.status === "stopped") && campaign.smtpAccount ? (
            <CampaignSendingMailboxes
              campaignId={campaign.id}
              mailboxes={mailboxesForEditor}
              initialSelected={campaign.sendingAccounts.map((s) => s.smtpAccountId)}
            />
          ) : null}

          <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-6">
            <MetricCard value={KEYS.reduce((a, k) => a + stats[k], 0)} label="Recipients" />
            <MetricCard value={stats.sent} label="Sent" tone="emerald" />
            <MetricCard value={stats.failed} label="Failed" tone="red" />
            <MetricCard value={stats.skipped} label="Skipped" />
            <MetricCard value={bouncedRecipientsList.length} label="Bounced" tone={bouncedRecipientsList.length ? "red" : "slate"} />
            <MetricCard value={stats.pending + stats.sending} label="Remaining" />
          </div>

          <Card>
            <CardHeader title="Message log" description="Per-recipient send status" />
            {recipients.length === 0 ? (
              <EmptyState
                title="No recipients yet"
                description="Start the campaign to build the recipient list from your leads."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-6 py-3">Recipient</th>
                      <th className="px-4 py-3">Name</th>
                      <th className="px-4 py-3">Sending mailbox</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Opens</th>
                      <th className="px-4 py-3">Attempts</th>
                      <th className="px-4 py-3">Last error</th>
                      <th className="px-4 py-3">Sent at</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {recipients.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50">
                        <td className="px-6 py-3 text-slate-600">{r.recipient}</td>
                        <td className="px-4 py-3 text-slate-600">
                          {r.lead ? `${r.lead.firstName} ${r.lead.lastName ?? ""}`.trim() : "—"}
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          {r.smtpAccount?.email ?? legacySmtpEmail ?? "—"}
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge status={r.status} />
                          {bounceByRecipient.has(r.id) ? (
                            <span className="ml-1.5 rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700">Bounced</span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3">
                          {opensByRecipient.has(r.id) ? (
                            <span
                              className={`rounded px-2 py-0.5 text-xs font-semibold ${
                                opensByRecipient.get(r.id)!.count >= 3 ? "bg-orange-100 text-orange-800" : "bg-emerald-50 text-emerald-700"
                              }`}
                              title={`Last opened ${opensByRecipient.get(r.id)!.last?.toLocaleString() ?? ""}`}
                            >
                              {opensByRecipient.get(r.id)!.count}×
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-500">{r.attempts}</td>
                        <td className="px-4 py-3">
                          <span className="block max-w-[240px] truncate text-xs text-slate-500" title={r.lastError ?? ""}>
                            {r.lastError ?? "—"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-slate-500">
                          {r.sentAt ? r.sentAt.toLocaleString() : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : null}

      {tab === "followups" ? (
        <CampaignFollowUps
          campaignId={campaign.id}
          followUpEnabled={campaign.followUpEnabled}
          followUpPaused={campaign.followUpPaused}
          templates={followUpTemplates}
          allowConfigEdit={campaign.status === "draft" || campaign.status === "stopped"}
        />
      ) : null}

      {tab === "opens" ? (
        <>
          <div className="mb-4">
            <Alert kind="info">
              Opens are <strong>recorded pixel requests</strong>. Unique opens = distinct recipients with at least one
              request; total opens = all recorded events (same-requester bursts within a short window are collapsed).
              A recipient with <strong>no recorded open is never the same as &ldquo;did not read&rdquo;</strong> — image
              blocking and privacy proxies silence tracking entirely.
            </Alert>
          </div>
          {!analytics.openTrackingOn ? (
            <Card>
              <EmptyState
                title="Tracking not enabled"
                description="Open tracking is off for this campaign (or globally). Enable it and start the campaign to collect opens."
              />
            </Card>
          ) : (
            <>
              <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-4">
                <MetricCard value={analytics.uniqueOpeners} label="Unique opens" tone="emerald" />
                <MetricCard value={analytics.openEvents} label="Total recorded opens" />
                <MetricCard value={analytics.humanOpens} label="Estimated human opens" />
                <MetricCard value={analytics.automatedOpens} label="Automated opens" tone="amber" />
              </div>
              <Card className="mb-6">
                <CardHeader
                  title="Who opened"
                  description={`${openers.length} recipients with real opens, most opens first. ${openers.filter((o) => o.count >= 3).length} opened 3+ times.`}
                />
                {openers.length === 0 ? (
                  <EmptyState title="No opens yet" description="Recipients appear here after their first real open." />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                        <tr>
                          <th className="px-6 py-3">Recipient</th>
                          <th className="px-4 py-3">Name</th>
                          <th className="px-4 py-3">Opens</th>
                          <th className="px-4 py-3">Last opened</th>
                          <th className="px-4 py-3">Sent</th>
                          <th className="px-4 py-3">Replied</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {openers.map(({ r, count, last }) => (
                          <tr key={r.id} className="hover:bg-slate-50">
                            <td className="px-6 py-3 text-slate-700">{r.recipient}</td>
                            <td className="px-4 py-3 text-slate-600">
                              {r.lead ? [r.lead.firstName !== "there" ? r.lead.firstName : "", r.lead.lastName].filter(Boolean).join(" ") || "—" : "—"}
                              {r.lead?.practiceName ? <span className="block text-xs text-slate-400">{r.lead.practiceName}</span> : null}
                            </td>
                            <td className="px-4 py-3">
                              <span className={`rounded px-2 py-0.5 text-xs font-semibold ${count >= 3 ? "bg-orange-100 text-orange-800" : "bg-emerald-50 text-emerald-700"}`}>
                                {count}×
                              </span>
                            </td>
                            <td className="px-4 py-3 text-slate-500">{last ? last.toLocaleString() : "—"}</td>
                            <td className="px-4 py-3 text-slate-500">{r.sentAt ? r.sentAt.toLocaleDateString() : "—"}</td>
                            <td className="px-4 py-3">
                              {repliedSet.has(r.id) ? <span className="text-xs font-medium text-emerald-700">Yes</span> : <span className="text-xs text-slate-400">No</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
              <Card>
                <CardHeader
                  title="Automated vs human"
                  description="User-Agent classification is a documented heuristic, not proof of a human read"
                />
                {analytics.openEvents === 0 ? (
                  <EmptyState
                    title="No recorded opens"
                    description="No pixel requests have been recorded for this campaign yet. This does not mean the mail was unread."
                  />
                ) : (
                  <p className="px-6 py-4 text-sm text-slate-600">
                    {analytics.automatedOpeners} recipient{analytics.automatedOpeners === 1 ? "" : "s"} recorded only
                    automated opens (mail gateways, scanners, proxies). Requests with no User-Agent are counted as
                    &ldquo;unknown&rdquo; and included in the human estimate conservatively — they are never claimed as
                    confirmed reads.
                  </p>
                )}
              </Card>

              <div className="mb-4 mt-8">
                <Alert kind="info">
                  Link clicks are <strong>recorded redirect requests</strong>. Unique clicks = distinct recipients with
                  at least one click; total clicks = all recorded events. Only links present in the <strong>HTML</strong>{" "}
                  part can be tracked — plain-text readers and clients that strip links produce no click events.
                </Alert>
              </div>
              {!analytics.linkTrackingOn ? (
                <Card>
                  <EmptyState
                    title="Link tracking not enabled"
                    description="Link tracking is off for this campaign (or globally, via LINK_TRACKING_ENABLED). Enable it on the campaign and restart to collect clicks."
                  />
                </Card>
              ) : (
                <>
                  <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-4">
                    <MetricCard value={analytics.uniqueClickers} label="Unique clicks" tone="emerald" />
                    <MetricCard value={analytics.clickEvents} label="Total recorded clicks" />
                    <MetricCard value={analytics.humanClicks} label="Estimated human clicks" />
                    <MetricCard value={analytics.automatedClicks} label="Automated clicks" tone="amber" />
                  </div>
                  <Card>
                    <CardHeader title="Top links" description="Which links recipients clicked, by total clicks" />
                    {analytics.topLinks.length === 0 ? (
                      <EmptyState
                        title="No recorded clicks"
                        description="No link clicks have been recorded for this campaign yet. This does not mean the links were not seen."
                      />
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-sm">
                          <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                            <tr>
                              <th className="px-6 py-3">Destination</th>
                              <th className="px-4 py-3">Clicks</th>
                              <th className="px-4 py-3">Unique clickers</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {analytics.topLinks.map((l) => (
                              <tr key={l.destination} className="hover:bg-slate-50">
                                <td className="px-6 py-3">
                                  <span className="block max-w-[420px] truncate text-slate-600" title={l.destination}>
                                    {l.destination}
                                  </span>
                                </td>
                                <td className="px-4 py-3 text-slate-600">{l.clicks}</td>
                                <td className="px-4 py-3 text-slate-600">{l.uniqueClickers}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Card>
                </>
              )}
            </>
          )}
        </>
      ) : null}

      {tab === "replies" ? (
        <>
          {!analytics.replySyncOn ? (
            <div className="mb-4">
              <Alert kind="info">Reply synchronization not configured globally (REPLY_SYNC_ENABLED is off).</Alert>
            </div>
          ) : null}
          {analytics.legacySmtp ? (
            <div className="mb-4">
              <Alert kind="info">
                This is an SMTP-only campaign. Replies can only be attributed when the sending mailbox has IMAP
                configured; otherwise reply synchronization is unavailable for it.
              </Alert>
            </div>
          ) : null}
          <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-2">
            <MetricCard value={analytics.matchedReplies} label="Replies attributed to this campaign" tone="emerald" />
            <MetricCard value={analytics.unmatchedReplies} label="Reply-shaped messages needing review (inbox-wide)" tone="amber" />
          </div>
          <Card>
            <CardHeader
              title="How replies are attributed"
              description="Only messages whose In-Reply-To/References carry this send's Message-ID token"
            />
            <div className="px-6 py-4 text-sm text-slate-600">
              <p>
                A reply is attributed to a recipient only when our own Message-ID token (<code className="rounded bg-slate-100 px-1 font-mono text-xs">leo-…</code>)
                appears in its references. Unmatched reply-shaped messages are kept in an inbox-wide
                &ldquo;requires review&rdquo; bucket and are <strong>never</strong> invented into a campaign number.
              </p>
              {analytics.matchedReplies === 0 && analytics.unmatchedReplies === 0 ? (
                <p className="mt-3 text-slate-500">No replies recorded yet.</p>
              ) : null}
            </div>
          </Card>
        </>
      ) : null}

      {tab === "bounces" ? (
        <>
          <div className="mb-4">
            <Alert kind="info">
              A bounce is recorded when the receiving server <strong>refused the address while sending</strong>, or when a
              <strong>bounce notice</strong> (&ldquo;address not found&rdquo;) arrives later in the sending mailbox. A failure
              before acceptance (auth, TLS, connection, quota) is a sending failure, not a bounce.
              {campaign.microsoftAccount
                ? " Microsoft bounce feeds are unavailable with the current scopes, so no bounces are shown for Outlook."
                : campaign.googleAccount
                  ? " Gmail bounce feeds are unavailable with the current scopes, so no bounces are shown for Gmail."
                  : ""}
            </Alert>
          </div>
          <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-4">
            <MetricCard value={analytics.hardBounces} label="Hard bounces" tone="red" />
            <MetricCard value={analytics.softBounces} label="Soft bounces" tone="amber" />
            <MetricCard value={analytics.otherBounces} label="Other delivery failures" />
            <MetricCard value={analytics.bouncedRecipients} label="Recipients bounced" />
          </div>
          {bouncedRecipientsList.length === 0 ? (
            <Card>
              <EmptyState
                title="No recorded bounces"
                description="Nothing from this campaign has come back undelivered yet."
              />
            </Card>
          ) : (
            <Card>
              <CardHeader
                title="Bounced recipients"
                description={`${bouncedRecipientsList.length} of ${recipients.filter((r) => r.sentAt).length} sent came back undelivered. Each is suppressed and its follow-ups stopped.`}
              />
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-6 py-3">Recipient</th>
                      <th className="px-4 py-3">Sent from</th>
                      <th className="px-4 py-3">Type</th>
                      <th className="px-4 py-3">Code</th>
                      <th className="px-4 py-3">When</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {bouncedRecipientsList.map((r) => {
                      const b = bounceByRecipient.get(r.id)!;
                      return (
                        <tr key={r.id}>
                          <td className="px-6 py-2.5 text-slate-700">{r.recipient}</td>
                          <td className="px-4 py-2.5 text-slate-600">{r.smtpAccount?.email ?? "—"}</td>
                          <td className="px-4 py-2.5 text-slate-600">
                            {b.source === "bounce_notice" ? "Bounce notice" : "Refused at send"} · {b.kind}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{b.code ?? "—"}</td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-slate-500">{b.at.toLocaleString()}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      ) : null}

      {tab === "failures" ? (
        <>
          <div className="mb-4">
            <Alert kind="info">
              Sending failures are errors that happened <strong>before the server accepted or rejected</strong> the
              message (authentication, connection, TLS, quota, provider API errors). They are distinct from bounces,
              which are server-reported per-address rejections after acceptance.
            </Alert>
          </div>
          <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-3">
            <MetricCard value={analytics.failed} label="Failed recipients" tone="red" />
            <MetricCard value={analytics.sent} label="Delivered (accepted)" tone="emerald" />
            <MetricCard value={analytics.bouncedRecipients} label="Bounced recipients" tone="amber" />
          </div>
          <Card>
            <CardHeader title="Failed recipients" description="Per-recipient error recorded by the send worker" />
            {recipients.filter((r) => r.status === "failed").length === 0 ? (
              <EmptyState title="No sending failures" description="No recipient failed to send for this campaign." />
            ) : (
              <ul className="divide-y divide-slate-100 text-sm">
                {recipients
                  .filter((r) => r.status === "failed")
                  .map((r) => (
                    <li key={r.id} className="flex items-center justify-between gap-3 px-6 py-2.5">
                      <span className="truncate text-slate-600">{r.recipient}</span>
                      <span className="truncate text-xs text-slate-400" title={r.lastError ?? ""}>
                        {r.lastError ?? "—"}
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </Card>
        </>
      ) : null}

      {tab === "mailboxes" ? (
        <Card>
          <CardHeader
            title="Mailbox performance"
            description="How each sending mailbox assigned to this campaign performed"
          />
          {mailboxPerf.length === 0 ? (
            <EmptyState
              title="No mailbox data yet"
              description="Start the campaign to assign sending mailboxes and collect per-mailbox results."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-6 py-3">Mailbox</th>
                    <th className="px-4 py-3">Recipients</th>
                    <th className="px-4 py-3">Sent</th>
                    <th className="px-4 py-3">Failed</th>
                    <th className="px-4 py-3">Bounces</th>
                    <th className="px-4 py-3">Unique opens</th>
                    <th className="px-4 py-3">Replies</th>
                    <th className="px-4 py-3">Health</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {mailboxPerf.map((m) => (
                    <tr key={m.mailboxId} className="hover:bg-slate-50">
                      <td className="px-6 py-3">
                        <Link href={`/mailboxes/${m.mailboxId}?kind=${m.kind}`} className="font-medium text-brand-600 hover:underline">
                          {m.label}
                        </Link>
                        <span className="block text-xs capitalize text-slate-400">{m.kind}</span>
                      </td>
                      <td className="px-4 py-3 text-slate-600">{m.recipients}</td>
                      <td className="px-4 py-3 text-emerald-600">{m.sent}</td>
                      <td className="px-4 py-3 text-red-600">{m.failed}</td>
                      <td className="px-4 py-3 text-slate-600">{m.bounces}</td>
                      <td className="px-4 py-3 text-slate-600">{m.uniqueOpens}</td>
                      <td className="px-4 py-3 text-slate-600">{m.matchedReplies}</td>
                      <td className="px-4 py-3">
                        <ButtonLink href={`/mailboxes/${m.mailboxId}?kind=${m.kind}`} variant="ghost">View</ButtonLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : null}
    </div>
  );
}
