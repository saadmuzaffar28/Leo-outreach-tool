"use client";

import Link from "next/link";
import React, { useCallback, useEffect, useState } from "react";

type Row = {
  recipientId: string;
  email: string;
  name: string;
  practice: string | null;
  campaignId: string;
  campaignName: string;
  opens: number;
  firstOpenedAt: string;
  lastOpenedAt: string;
  sentAt: string | null;
  replied: boolean;
  followUpsSent: number;
};

function ago(iso: string) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 60) return `${mins}m ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function OpenedClient({ campaigns }: { campaigns: { id: string; name: string }[] }) {
  const [days, setDays] = useState(30);
  const [campaignId, setCampaignId] = useState("");
  const [noReply, setNoReply] = useState(true);
  const [minOpens, setMinOpens] = useState(1);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const p = new URLSearchParams({ days: String(days), minOpens: String(minOpens) });
    if (campaignId) p.set("campaignId", campaignId);
    if (noReply) p.set("noReply", "1");
    try {
      const res = await fetch(`/api/opened?${p}`, { cache: "no-store" });
      const data = await res.json();
      setRows(data.rows ?? []);
    } finally {
      setLoading(false);
    }
  }, [days, campaignId, noReply, minOpens]);

  useEffect(() => {
    load();
  }, [load]);

  async function saveGroup() {
    setSaving(true);
    setNote(null);
    try {
      const res = await fetch("/api/opened/group", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days, campaignId: campaignId || undefined, minOpens }),
      });
      const data = await res.json();
      setNote(
        res.ok
          ? `Saved ${data.added} contacts to the group "${data.group.name}". Create a campaign for that group with a follow-up written for readers.`
          : data.error ?? "Could not save the group.",
      );
    } finally {
      setSaving(false);
    }
  }

  const hot = rows.filter((r) => r.opens >= 3).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm">
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
        <select value={campaignId} onChange={(e) => setCampaignId(e.target.value)} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm">
          <option value="">All campaigns</option>
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select value={minOpens} onChange={(e) => setMinOpens(Number(e.target.value))} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm">
          <option value={1}>Opened at least once</option>
          <option value={2}>Opened 2+ times</option>
          <option value={3}>Opened 3+ times (hot)</option>
        </select>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={noReply} onChange={(e) => setNoReply(e.target.checked)} />
          Only people who haven&apos;t replied
        </label>
        <button
          onClick={saveGroup}
          disabled={saving || rows.length === 0}
          className="ml-auto h-9 rounded-lg bg-brand-600 px-3 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save as group for a follow-up"}
        </button>
      </div>
      <p className="text-xs text-slate-500">
        {rows.length} people · {hot} opened 3+ times. Automated opens (scanners, link checkers) are excluded; Apple Mail can still
        count as an open, so treat this as interest, not proof. Only campaigns with open tracking on are counted.
      </p>
      {note ? <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{note}</p> : null}

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        {loading ? (
          <p className="p-6 text-sm text-slate-500">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-slate-500">No opens in this window yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Contact</th>
                <th className="px-4 py-3">Opens</th>
                <th className="px-4 py-3">Last opened</th>
                <th className="px-4 py-3">Campaign</th>
                <th className="px-4 py-3">Follow-ups sent</th>
                <th className="px-4 py-3">Replied</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r) => (
                <tr key={r.recipientId} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-slate-800">{r.email}</div>
                    <div className="text-xs text-slate-500">
                      {[r.name, r.practice].filter(Boolean).join(" · ")}
                    </div>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={`rounded px-2 py-0.5 text-xs font-semibold ${r.opens >= 3 ? "bg-orange-100 text-orange-800" : "bg-slate-100 text-slate-700"}`}>
                      {r.opens}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-slate-600">{ago(r.lastOpenedAt)}</td>
                  <td className="px-4 py-2.5">
                    <Link href={`/campaigns/${r.campaignId}`} className="text-brand-700 hover:underline">
                      {r.campaignName}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 text-slate-600">{r.followUpsSent}</td>
                  <td className="px-4 py-2.5">
                    {r.replied ? <span className="text-xs font-medium text-emerald-700">Yes</span> : <span className="text-xs text-slate-400">No</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
