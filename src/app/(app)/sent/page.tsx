import Link from "next/link";
import { redirect } from "next/navigation";
import { Prisma } from "@prisma/client";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PageHeader, Card, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

type SearchParams = { mailbox?: string; q?: string; page?: string; tab?: string };

function fmt(d: Date | null) {
  return d ? d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
}

const th = "px-4 py-3";
const td = "px-4 py-2.5";

export default async function SentPage({ searchParams }: { searchParams: SearchParams }) {
  const session = await getSession();
  if (!session) redirect("/login");
  const userId = session.sub;
  const tab = searchParams.tab === "replies" ? "replies" : "campaign";
  const mailbox = searchParams.mailbox?.trim() || "";
  const q = searchParams.q?.trim() || "";
  const page = Math.max(1, Number(searchParams.page) || 1);

  const accounts = await prisma.smtpAccount.findMany({
    where: { userId },
    select: { id: true, email: true },
    orderBy: { email: "asc" },
  });
  const mailboxId = accounts.find((a) => a.email === mailbox)?.id;

  const qs = (extra: Record<string, string | number>) => {
    const merged: Record<string, string | number> = { tab, mailbox, q, page, ...extra };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(merged)) {
      if (v === "" || (k === "page" && v === 1) || (k === "tab" && v === "campaign")) continue;
      p.set(k, String(v));
    }
    const s = p.toString();
    return s ? `/sent?${s}` : "/sent";
  };

  let rows: React.ReactNode = null;
  let total = 0;

  if (tab === "campaign") {
    const where: Prisma.CampaignRecipientWhereInput = {
      campaign: { userId },
      status: "sent",
      isTest: false,
      ...(mailboxId ? { smtpAccountId: mailboxId } : {}),
      ...(q
        ? {
            OR: [
              { recipient: { contains: q, mode: "insensitive" } },
              { subject: { contains: q, mode: "insensitive" } },
              { lead: { practiceName: { contains: q, mode: "insensitive" } } },
              { lead: { firstName: { contains: q, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const [count, sent] = await Promise.all([
      prisma.campaignRecipient.count({ where }),
      prisma.campaignRecipient.findMany({
        where,
        orderBy: { sentAt: "desc" },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true,
          recipient: true,
          subject: true,
          sentAt: true,
          smtpAccount: { select: { email: true } },
          campaign: { select: { id: true, name: true, smtpAccount: { select: { email: true } } } },
          lead: { select: { firstName: true, lastName: true, practiceName: true } },
        },
      }),
    ]);
    total = count;
    const replied = await prisma.emailReplyEvent.findMany({
      where: { userId, kind: "reply", recipientId: { in: sent.map((s) => s.id) } },
      select: { recipientId: true },
    });
    const repliedSet = new Set(replied.map((r) => r.recipientId));
    rows = (
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
          <tr>
            <th className={th}>To</th>
            <th className={th}>Subject</th>
            <th className={th}>From mailbox</th>
            <th className={th}>Campaign</th>
            <th className={th}>Sent</th>
            <th className={th}>Reply</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {sent.map((s) => (
            <tr key={s.id} className="hover:bg-slate-50">
              <td className={td}>
                <div className="font-medium text-slate-800">{s.recipient}</div>
                {s.lead ? (
                  <div className="text-xs text-slate-500">
                    {[s.lead.firstName, s.lead.lastName].filter(Boolean).join(" ")}
                    {s.lead.practiceName ? ` · ${s.lead.practiceName}` : ""}
                  </div>
                ) : null}
              </td>
              <td className={`${td} max-w-[280px] truncate text-slate-700`}>{s.subject ?? "—"}</td>
              <td className={`${td} text-slate-600`}>{s.smtpAccount?.email ?? s.campaign.smtpAccount?.email ?? "—"}</td>
              <td className={td}>
                <Link href={`/campaigns/${s.campaign.id}`} className="text-brand-700 hover:underline">
                  {s.campaign.name}
                </Link>
              </td>
              <td className={`${td} whitespace-nowrap text-slate-600`}>{fmt(s.sentAt)}</td>
              <td className={td}>
                {repliedSet.has(s.id) ? (
                  <Link href="/inbox" className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                    Replied
                  </Link>
                ) : (
                  <span className="text-xs text-slate-400">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  } else {
    const where: Prisma.InboxSentReplyWhereInput = {
      userId,
      ...(mailbox ? { fromEmail: mailbox } : {}),
      ...(q
        ? {
            OR: [
              { toEmail: { contains: q, mode: "insensitive" } },
              { subject: { contains: q, mode: "insensitive" } },
              { bodyText: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    };
    const [count, sent] = await Promise.all([
      prisma.inboxSentReply.count({ where }),
      prisma.inboxSentReply.findMany({ where, orderBy: { sentAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    ]);
    total = count;
    rows = (
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
          <tr>
            <th className={th}>To</th>
            <th className={th}>Subject</th>
            <th className={th}>Message</th>
            <th className={th}>From mailbox</th>
            <th className={th}>Sent</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {sent.map((s) => (
            <tr key={s.id} className="hover:bg-slate-50">
              <td className={`${td} font-medium text-slate-800`}>{s.toEmail}</td>
              <td className={`${td} max-w-[220px] truncate text-slate-700`}>{s.subject}</td>
              <td className={`${td} max-w-[360px] truncate text-slate-600`}>{s.bodyText}</td>
              <td className={`${td} text-slate-600`}>{s.fromEmail}</td>
              <td className={`${td} whitespace-nowrap text-slate-600`}>{fmt(s.sentAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const tabClass = (active: boolean) =>
    `rounded-md px-3 py-1.5 text-sm font-medium ${active ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`;

  return (
    <div>
      <PageHeader title="Sent" description="Everything sent from all your mailboxes: campaign emails and replies you sent from the Inbox." />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-slate-200 bg-white p-0.5">
          <Link href={qs({ tab: "campaign", page: 1 })} className={tabClass(tab === "campaign")}>
            Campaign emails
          </Link>
          <Link href={qs({ tab: "replies", page: 1 })} className={tabClass(tab === "replies")}>
            My replies
          </Link>
        </div>
        <form action="/sent" className="flex flex-1 flex-wrap gap-2">
          {tab === "replies" ? <input type="hidden" name="tab" value="replies" /> : null}
          <select name="mailbox" defaultValue={mailbox} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700">
            <option value="">All mailboxes ({accounts.length})</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.email}>
                {a.email}
              </option>
            ))}
          </select>
          <input
            name="q"
            defaultValue={q}
            placeholder="Search recipient, subject, practice…"
            className="h-9 min-w-[200px] flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm"
          />
          <button className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Filter
          </button>
        </form>
      </div>

      <Card className="overflow-x-auto">
        {total === 0 ? (
          <EmptyState title="Nothing sent yet" description="Sent emails appear here once a campaign sends or you reply from the Inbox." />
        ) : (
          rows
        )}
      </Card>

      {total > 0 ? (
        <div className="mt-4 flex items-center justify-between text-sm text-slate-600">
          <span>
            {total.toLocaleString()} sent · page {page} of {pages}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Link href={qs({ page: page - 1 })} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 hover:bg-slate-50">
                Previous
              </Link>
            ) : null}
            {page < pages ? (
              <Link href={qs({ page: page + 1 })} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 hover:bg-slate-50">
                Next
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
