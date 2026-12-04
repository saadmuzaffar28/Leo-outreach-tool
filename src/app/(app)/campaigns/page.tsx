import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader, Card, StatusBadge, ButtonLink, EmptyState, Progress } from "@/components/ui";
import { Icon } from "@/components/icons";
import { SectionTabs } from "@/components/section-tabs";
import { SmsCampaignsTable } from "@/components/sms/sms-campaigns-table";
import { DemoModeBanner } from "@/components/sms/demo-banner";
import { DeleteCampaignButton } from "@/components/delete-campaign-button";
import { campaignTemplateName } from "@/lib/templates";
import type { RecipientStatus } from "@/lib/campaigns";
import { getSmsCampaignRows } from "@/lib/sms-stats";

const KEYS: RecipientStatus[] = ["pending", "sending", "sent", "failed", "skipped"];

type SearchParams = {
  tab?: string;
};

export const dynamic = "force-dynamic";

export default async function CampaignsPage({ searchParams }: { searchParams: SearchParams }) {
  const session = await getSession();
  if (!session) redirect("/login");

  const tab = searchParams.tab === "email" ? "email" : "sms";

  if (tab === "sms") {
    const smsCampaigns = await getSmsCampaignRows(session.sub);
    return (
      <div>
        <PageHeader
          title="Campaigns"
          description="Create and manage SMS and email outreach campaigns"
        />
        <SectionTabs
          baseUrl="/campaigns"
          tabs={[
            { key: "sms", label: "SMS Campaigns" },
            { key: "email", label: "Email Campaigns" },
          ]}
          active={tab}
        />
        <DemoModeBanner />
        <div className="mb-4">
          <ButtonLink href="/sms/campaigns/new">New SMS campaign</ButtonLink>
        </div>
        <SmsCampaignsTable campaigns={smsCampaigns} />
      </div>
    );
  }

  const campaigns = await prisma.campaign.findMany({
    where: { userId: session.sub },
    orderBy: { updatedAt: "desc" },
    include: { template: true },
  });

  const counts = await prisma.campaignRecipient.groupBy({
    by: ["campaignId", "status"],
    where: { campaignId: { in: campaigns.map((c) => c.id) } },
    _count: { _all: true },
  });
  const byCampaign = new Map<string, Record<string, number>>();
  for (const row of counts) {
    const bucket = byCampaign.get(row.campaignId) ?? {};
    bucket[row.status] = row._count._all;
    byCampaign.set(row.campaignId, bucket);
  }

  return (
    <div>
      <PageHeader
        title="Campaigns"
        description="Create and manage SMS and email outreach campaigns"
      />
      <SectionTabs
        baseUrl="/campaigns"
        tabs={[
          { key: "sms", label: "SMS Campaigns" },
          { key: "email", label: "Email Campaigns" },
        ]}
        active={tab}
      />

      <div className="mb-4 flex items-center justify-between">
        <p className="text-sm text-slate-500">Gmail-based outreach to your email leads.</p>
        <ButtonLink href="/campaigns/new">New email campaign</ButtonLink>
      </div>

      {campaigns.length === 0 ? (
        <Card>
          <EmptyState
            title="No email campaigns yet"
            description="Connect a Gmail account, import leads, then create a campaign."
            action={<ButtonLink href="/campaigns/new">Create campaign</ButtonLink>}
          />
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {campaigns.map((c) => {
            const bucket = byCampaign.get(c.id) ?? {};
            const total = KEYS.reduce((acc, k) => acc + (bucket[k] ?? 0), 0);
            const sent = bucket["sent"] ?? 0;
            const failed = bucket["failed"] ?? 0;
            const skipped = bucket["skipped"] ?? 0;
            const remaining = (bucket["pending"] ?? 0) + (bucket["sending"] ?? 0);
            const pct = total > 0 ? ((sent + failed + skipped) / total) * 100 : 0;
            return (
              <Card key={c.id} className="flex flex-col p-5 transition-shadow hover:shadow-pop">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="mb-1.5 flex items-center gap-2">
                      <span className="inline-flex items-center rounded-md bg-brand-50 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-brand-700 ring-1 ring-inset ring-brand-100">
                        Email
                      </span>
                      <StatusBadge status={c.status} />
                    </div>
                    <Link
                      href={`/campaigns/${c.id}`}
                      className="block truncate text-[15px] font-semibold tracking-tight text-slate-900 hover:text-brand-700"
                    >
                      {c.name}
                    </Link>
                    <p className="mt-0.5 truncate text-[12.5px] text-slate-500">
                      {campaignTemplateName(c) ? `Template: ${campaignTemplateName(c)}` : "No template"}
                    </p>
                  </div>
                </div>

                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-slate-500">
                    <span>{total} recipient{total === 1 ? "" : "s"}</span>
                    <span className="tabular-nums">{Math.round(pct)}% complete</span>
                  </div>
                  <Progress
                    value={pct}
                    tone={failed > 0 ? "amber" : "brand"}
                    label={`${c.name} delivery progress`}
                  />
                </div>

                <dl className="mt-4 grid grid-cols-4 gap-2 rounded-xl bg-slate-50/80 px-3 py-2.5 text-center">
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Sent</dt>
                    <dd className="text-[15px] font-bold tabular-nums text-emerald-600">{sent}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Failed</dt>
                    <dd className={`text-[15px] font-bold tabular-nums ${failed > 0 ? "text-red-600" : "text-slate-400"}`}>
                      {failed}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Skipped</dt>
                    <dd className="text-[15px] font-bold tabular-nums text-slate-500">{skipped}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Left</dt>
                    <dd className="text-[15px] font-bold tabular-nums text-slate-700">{remaining}</dd>
                  </div>
                </dl>

                <div className="mt-4 flex items-center justify-end gap-1 border-t border-slate-100 pt-3">
                  <Link
                    href={`/campaigns/${c.id}`}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] font-semibold text-brand-600 transition-colors hover:bg-brand-50"
                  >
                    Manage
                    <Icon name="chevronRight" className="h-3.5 w-3.5" />
                  </Link>
                  <DeleteCampaignButton id={c.id} name={c.name} />
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
