"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, EmptyState, Alert } from "@/components/ui";
import {
  FollowUpSequenceEditor,
  type FollowUpSequenceValue,
  type FollowUpTemplateOption,
} from "@/components/follow-up-sequence-editor";

interface StepStat {
  stepNumber: number;
  sent: number;
  pending: number;
  failed: number;
  cancelled: number;
  opens: number;
  uniqueOpens: number;
  clicks: number;
  replies: number;
  bounces: number;
}
interface Split {
  opens: number;
  uniqueOpens: number;
  clicks: number;
  uniqueClicks: number;
  replies: number;
  bounces: number;
}
interface JobCell {
  stepNumber: number;
  status: string;
  scheduledFor: string;
  sentAt: string | null;
  mailboxId: string | null;
  provider: string | null;
  subject: string | null;
  lastError: string | null;
  cancelledReason: string | null;
}
interface Row {
  recipientId: string;
  email: string;
  initialStatus: string;
  initialSentAt: string | null;
  replied: boolean;
  steps: JobCell[];
}
interface Data {
  campaign: { id: string; name: string; status: string; followUpEnabled: boolean; followUpPaused: boolean };
  maxSteps: number;
  steps: { id: string; stepNumber: number; delayDays: number; scheduledDay: number | null; templateId: string | null; templateName: string | null }[];
  overview: {
    configuredSteps: number;
    totalScheduled: number;
    sent: number;
    pending: number;
    sending: number;
    failed: number;
    cancelled: number;
    skipped: number;
    recipientsReplied: number;
    completedSequences: number;
  };
  stepStats: StepStat[];
  analytics: { initial: Split; followUp: Split; combined: Split };
  recipients: Row[];
  upcoming: { id: string; stepNumber: number; scheduledFor: string; recipient: string | null }[];
}

const FILTERS = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "pending", label: "Pending" },
  { key: "replied", label: "Replied" },
  { key: "completed", label: "Completed" },
  { key: "cancelled", label: "Cancelled" },
  { key: "failed", label: "Failed" },
];

function Metric({ value, label, tone = "slate" }: { value: React.ReactNode; label: string; tone?: string }) {
  const color =
    tone === "emerald"
      ? "text-emerald-600"
      : tone === "red"
        ? "text-red-600"
        : tone === "amber"
          ? "text-amber-600"
          : "text-slate-900";
  return (
    <Card className="p-4 text-center">
      <p className={`text-2xl font-bold ${color}`}>{value}</p>
      <p className="text-xs text-slate-500">{label}</p>
    </Card>
  );
}

function statusTone(status: string): string {
  if (status === "sent") return "text-emerald-600";
  if (status === "failed") return "text-red-600";
  if (status === "cancelled" || status === "skipped") return "text-slate-400";
  if (status === "pending" || status === "sending") return "text-amber-600";
  return "text-slate-600";
}

export function CampaignFollowUps({
  campaignId,
  followUpEnabled,
  followUpPaused,
  templates,
  allowConfigEdit,
}: {
  campaignId: string;
  followUpEnabled: boolean;
  followUpPaused: boolean;
  templates: FollowUpTemplateOption[];
  allowConfigEdit: boolean;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [filter, setFilter] = useState("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<FollowUpSequenceValue>({ enabled: followUpEnabled, steps: [] });

  const load = useCallback(async () => {
    const res = await fetch(`/api/campaigns/${campaignId}/followups?filter=${filter}`);
    if (!res.ok) {
      setError("Failed to load follow-ups");
      return;
    }
    const d = (await res.json()) as Data;
    setData(d);
    setDraft({
      enabled: d.campaign.followUpEnabled,
      steps: d.steps.map((s) => ({ templateId: s.templateId ?? "", delayDays: s.delayDays })),
    });
  }, [campaignId, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  async function action(payload: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/followups`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? "Action failed");
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveConfig() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          followUpEnabled: draft.enabled,
          followUps: draft.steps.map((s) => ({ templateId: s.templateId, delayDays: s.delayDays })),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? "Could not save follow-ups");
      }
      setEditing(false);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (error && !data) return <Alert kind="error">{error}</Alert>;
  if (!data) return <p className="text-sm text-slate-500">Loading follow-ups…</p>;

  const { overview, stepStats, analytics } = data;

  if (!data.campaign.followUpEnabled && !editing) {
    return (
      <Card>
        <EmptyState
          title="Follow-ups are off for this campaign"
          description="No follow-up emails will be sent. Enable a sequence to reach contacts who don't reply."
        />
        {allowConfigEdit ? (
          <div className="px-6 pb-6">
            <Button type="button" onClick={() => setEditing(true)}>
              Configure follow-ups
            </Button>
          </div>
        ) : null}
      </Card>
    );
  }

  if (editing) {
    return (
      <Card>
        <CardHeader title="Follow-up sequence" description="Changes apply to sends that have not happened yet" />
        <div className="space-y-4 px-6 py-4">
          {error ? <Alert kind="error">{error}</Alert> : null}
          <FollowUpSequenceEditor templates={templates} value={draft} onChange={setDraft} />
          <div className="flex gap-2">
            <Button type="button" onClick={saveConfig} disabled={busy}>
              {busy ? "Saving…" : "Save sequence"}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {error ? <Alert kind="error">{error}</Alert> : null}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Metric value={overview.sent} label="Follow-ups sent" tone="emerald" />
        <Metric value={overview.pending + overview.sending} label="Scheduled / pending" tone="amber" />
        <Metric value={overview.cancelled + overview.skipped} label="Cancelled / skipped" />
        <Metric value={overview.failed} label="Failed" tone="red" />
        <Metric value={overview.recipientsReplied} label="Recipients replied" tone="emerald" />
        <Metric value={overview.completedSequences} label="Completed sequences" />
        <Metric value={overview.totalScheduled} label="Total steps queued" />
        <Metric value={overview.configuredSteps} label="Steps configured" />
      </div>

      <Card>
        <CardHeader
          title="Sequence control"
          description="Pause or cancel the remaining sequence. Already-sent emails are never changed."
        />
        <div className="flex flex-wrap gap-2 px-6 py-4">
          {data.campaign.followUpPaused ? (
            <Button type="button" disabled={busy} onClick={() => action({ action: "resume" })}>
              Resume sequence
            </Button>
          ) : (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => action({ action: "pause" })}>
              Pause sequence
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              if (confirm("Cancel every remaining follow-up for this campaign?")) {
                void action({ action: "cancel_all" });
              }
            }}
          >
            Cancel all remaining
          </Button>
          {allowConfigEdit ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setEditing(true)}>
              Edit sequence
            </Button>
          ) : null}
          {data.campaign.followUpPaused ? (
            <span className="self-center text-xs font-medium text-amber-600">Sequence paused</span>
          ) : null}
        </div>
      </Card>

      <Card>
        <CardHeader title="Per-step results" description="Sends and engagement recorded against each follow-up step" />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-6 py-3">Step</th>
                <th className="px-4 py-3">Day</th>
                <th className="px-4 py-3">Sent</th>
                <th className="px-4 py-3">Pending</th>
                <th className="px-4 py-3">Failed</th>
                <th className="px-4 py-3">Cancelled</th>
                <th className="px-4 py-3">Opens</th>
                <th className="px-4 py-3">Unique opens</th>
                <th className="px-4 py-3">Clicks</th>
                <th className="px-4 py-3">Replies</th>
                <th className="px-4 py-3">Bounces</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.steps.map((s) => {
                const st = stepStats.find((x) => x.stepNumber === s.stepNumber);
                return (
                  <tr key={s.id} className="hover:bg-slate-50">
                    <td className="px-6 py-3 font-medium text-slate-700">
                      #{s.stepNumber}
                      {s.templateName ? <span className="block text-xs text-slate-400">{s.templateName}</span> : null}
                    </td>
                    <td className="px-4 py-3 text-slate-500">{s.scheduledDay != null ? `~day ${s.scheduledDay}` : "—"}</td>
                    <td className="px-4 py-3 text-emerald-600">{st?.sent ?? 0}</td>
                    <td className="px-4 py-3 text-amber-600">{st?.pending ?? 0}</td>
                    <td className="px-4 py-3 text-red-600">{st?.failed ?? 0}</td>
                    <td className="px-4 py-3 text-slate-500">{st?.cancelled ?? 0}</td>
                    <td className="px-4 py-3 text-slate-600">{st?.opens ?? 0}</td>
                    <td className="px-4 py-3 text-slate-600">{st?.uniqueOpens ?? 0}</td>
                    <td className="px-4 py-3 text-slate-600">{st?.clicks ?? 0}</td>
                    <td className="px-4 py-3 text-slate-600">{st?.replies ?? 0}</td>
                    <td className="px-4 py-3 text-slate-600">{st?.bounces ?? 0}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Initial vs follow-up performance"
          description="Distinguishes the original email from follow-ups, with combined totals"
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-6 py-3">Segment</th>
                <th className="px-4 py-3">Opens</th>
                <th className="px-4 py-3">Unique opens</th>
                <th className="px-4 py-3">Clicks</th>
                <th className="px-4 py-3">Unique clicks</th>
                <th className="px-4 py-3">Replies</th>
                <th className="px-4 py-3">Bounces</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {[
                { label: "Initial email", s: analytics.initial },
                { label: "Follow-ups", s: analytics.followUp },
                { label: "Combined", s: analytics.combined },
              ].map((r) => (
                <tr key={r.label} className="hover:bg-slate-50">
                  <td className="px-6 py-3 font-medium text-slate-700">{r.label}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.opens}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.uniqueOpens}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.clicks}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.uniqueClicks}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.replies}</td>
                  <td className="px-4 py-3 text-slate-600">{r.s.bounces}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {data.upcoming.length > 0 ? (
        <Card>
          <CardHeader title="Upcoming follow-ups" description="Next scheduled sends" />
          <ul className="divide-y divide-slate-100 text-sm">
            {data.upcoming.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-3 px-6 py-2.5">
                <span className="truncate text-slate-600">{u.recipient ?? "—"}</span>
                <span className="text-xs text-slate-500">
                  Step {u.stepNumber} · {new Date(u.scheduledFor).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="Recipient follow-ups" description="Initial email and each follow-up step per contact" />
        <div className="mb-3 flex flex-wrap gap-2 px-6">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={
                filter === f.key
                  ? "rounded-full bg-brand-600 px-3 py-1 text-xs font-semibold text-white"
                  : "rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
              }
            >
              {f.label}
            </button>
          ))}
        </div>
        {data.recipients.length === 0 ? (
          <EmptyState title="No recipients match" description="Nothing to show for this filter yet." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-100 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-6 py-3">Recipient</th>
                  <th className="px-4 py-3">Initial</th>
                  <th className="px-4 py-3">Reply</th>
                  {Array.from({ length: data.steps.length }).map((_, i) => (
                    <th key={i} className="px-4 py-3">
                      Step {i + 1}
                    </th>
                  ))}
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.recipients.map((r) => (
                  <tr key={r.recipientId} className="hover:bg-slate-50">
                    <td className="px-6 py-3 text-slate-600">{r.email}</td>
                    <td className="px-4 py-3">
                      <span className={statusTone(r.initialStatus)}>{r.initialStatus}</span>
                      {r.initialSentAt ? (
                        <span className="block text-xs text-slate-400">{new Date(r.initialSentAt).toLocaleDateString()}</span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">
                      {r.replied ? <span className="text-emerald-600">Replied</span> : <span className="text-slate-300">—</span>}
                    </td>
                    {Array.from({ length: data.steps.length }).map((_, i) => {
                      const cell = r.steps.find((s) => s.stepNumber === i + 1);
                      if (!cell) return <td key={i} className="px-4 py-3 text-slate-300">Not sent</td>;
                      return (
                        <td key={i} className="px-4 py-3">
                          <span className={statusTone(cell.status)}>{cell.status}</span>
                          <span className="block text-xs text-slate-400">
                            {cell.sentAt
                              ? `sent ${new Date(cell.sentAt).toLocaleDateString()}`
                              : `due ${new Date(cell.scheduledFor).toLocaleDateString()}`}
                          </span>
                          {cell.mailboxId ? (
                            <span className="block text-[10px] text-slate-400">{cell.provider ?? "mailbox"} · {cell.mailboxId.slice(0, 6)}…</span>
                          ) : null}
                          {cell.lastError ? (
                            <span className="block max-w-[180px] truncate text-xs text-red-500" title={cell.lastError}>
                              {cell.lastError}
                            </span>
                          ) : null}
                          {cell.cancelledReason ? (
                            <span className="block text-xs text-slate-400">cancelled: {cell.cancelledReason}</span>
                          ) : null}
                        </td>
                      );
                    })}
                    <td className="px-4 py-3">
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (confirm(`Stop all remaining follow-ups for ${r.email}?`)) {
                            void action({ action: "cancel_recipient", recipientId: r.recipientId });
                          }
                        }}
                      >
                        Stop
                      </Button>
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
