"use client";

import Link from "next/link";
import React, { useCallback, useEffect, useRef, useState } from "react";

type Item = {
  id: string;
  sender: string;
  fromName: string | null;
  subject: string | null;
  snippet: string | null;
  receivedAt: string;
  isRead: boolean;
  archived: boolean;
  mailbox: string | null;
  matched: boolean;
  campaignId: string | null;
  campaignName: string | null;
  leadName: string | null;
  practiceName: string | null;
  repliedByUs: boolean;
  kind: string;
  folder: string;
  optOut: boolean;
};

type Detail = {
  id: string;
  sender: string;
  fromName: string | null;
  subject: string | null;
  receivedAt: string;
  mailbox: string | null;
  canReply: boolean;
  archived: boolean;
  suppressed: boolean;
  matched: boolean;
  kind: string;
  folder: string;
  optOut: boolean;
  body: string | null;
  fullBody: string | null;
  bodyMissing: boolean;
  original: {
    subject: string | null;
    sentAt: string | null;
    campaign: { id: string; name: string } | null;
    lead: { id: string; firstName: string; lastName: string | null; practiceName: string | null; phone: string | null } | null;
  } | null;
  sentReplies: { id: string; fromEmail: string; bodyText: string; sentAt: string }[];
  history: { id: string; subject: string | null; snippet: string | null; receivedAt: string }[];
};

type View = "all" | "leads" | "unread" | "spam" | "archived";

function when(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = (now.getTime() - d.getTime()) / 86_400_000;
  if (days < 6) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function displayName(i: { fromName: string | null; sender: string; leadName?: string | null }) {
  return i.leadName || i.fromName || i.sender;
}

const KIND_LABEL: Record<string, [string, string]> = {
  reply: ["Lead reply", "bg-brand-50 text-brand-700"],
  auto_reply: ["Auto-reply", "bg-sky-50 text-sky-700"],
  bounce: ["Bounce", "bg-red-50 text-red-700"],
  other: ["Other mail", "bg-slate-100 text-slate-600"],
};

function KindBadges({ kind, folder }: { kind: string; folder: string }) {
  const [label, cls] = KIND_LABEL[kind] ?? KIND_LABEL.other;
  return (
    <>
      {folder === "spam" ? <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[11px] font-medium text-orange-800">Spam</span> : null}
      <span className={`rounded px-1.5 py-0.5 text-[11px] ${cls}`}>{label}</span>
    </>
  );
}

export function InboxClient({ mailboxes }: { mailboxes: string[] }) {
  const [view, setView] = useState<View>("all");
  const [mailbox, setMailbox] = useState("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [unread, setUnread] = useState(0);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showQuoted, setShowQuoted] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const firstSync = useRef(false);
  const replyBox = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(
    async (opts: { append?: boolean } = {}) => {
      const params = new URLSearchParams({ view });
      if (mailbox) params.set("mailbox", mailbox);
      if (query) params.set("q", query);
      if (opts.append && nextBefore) params.set("before", nextBefore);
      if (!opts.append) setLoading(true);
      try {
        const res = await fetch(`/api/inbox?${params}`, { cache: "no-store" });
        if (!res.ok) throw new Error("load failed");
        const data = (await res.json()) as { items: Item[]; unread: number; nextBefore: string | null };
        setItems((prev) => (opts.append ? [...prev, ...data.items] : data.items));
        setUnread(data.unread);
        setNextBefore(data.nextBefore);
      } catch {
        setError("Could not load the inbox.");
      } finally {
        setLoading(false);
      }
    },
    [view, mailbox, query, nextBefore],
  );

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, mailbox, query]);

  const sync = useCallback(
    async (rescanDays?: number) => {
      setSyncing(true);
      setSyncNote(rescanDays ? `Re-reading the last ${rescanDays} days of every mailbox…` : null);
      try {
        const res = await fetch("/api/inbox/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(rescanDays ? { rescanDays } : {}),
        });
        const data = await res.json().catch(() => null);
        if (data?.imap) {
          const bad = data.imap.failed + data.imap.unavailable;
          setSyncNote(
            `Checked ${data.imap.processed} mailbox${data.imap.processed === 1 ? "" : "es"}` +
              (bad ? ` · ${bad} could not be read (check Mailboxes)` : ""),
          );
        }
        await load();
      } finally {
        setSyncing(false);
      }
    },
    [load],
  );

  // Pull fresh mail when the page opens, then every 3 minutes while it is open.
  useEffect(() => {
    if (!firstSync.current) {
      firstSync.current = true;
      sync();
    }
    const t = setInterval(() => sync(), 180_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function open(id: string) {
    setSelected(id);
    setDetail(null);
    setDraft("");
    setShowQuoted(false);
    setError(null);
    setNotice(null);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/inbox/${id}`, { cache: "no-store" });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { message: Detail };
      setDetail(data.message);
      setItems((prev) => prev.map((i) => (i.id === id ? { ...i, isRead: true } : i)));
      setUnread((u) => (items.find((i) => i.id === id && !i.isRead) ? Math.max(0, u - 1) : u));
    } catch {
      setError("Could not open this message.");
    } finally {
      setDetailLoading(false);
    }
  }

  async function patch(id: string, body: { isRead?: boolean; archived?: boolean }) {
    await fetch(`/api/inbox/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function archive(id: string, archived: boolean) {
    await patch(id, { archived });
    setItems((prev) => prev.filter((i) => i.id !== id));
    if (selected === id) {
      setSelected(null);
      setDetail(null);
    }
  }

  async function removeContact() {
    if (!detail) return;
    const who = detail.fromName ? `${detail.fromName} <${detail.sender}>` : detail.sender;
    if (!window.confirm(`Suppress ${who}?

They are added to the suppression list, every follow-up to them stops, and Leo never emails them again.`)) return;
    setRemoving(true);
    setError(null);
    try {
      const res = await fetch(`/api/inbox/${detail.id}/remove`, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Could not suppress");
      setNotice(`Suppressed ${data.emails.join(", ")}. ${data.followUpsStopped} follow-up${data.followUpsStopped === 1 ? "" : "s"} stopped.`);
      setDetail({ ...detail, suppressed: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not suppress");
    } finally {
      setRemoving(false);
    }
  }

  async function markUnread(id: string) {
    await patch(id, { isRead: false });
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, isRead: false } : i)));
    setUnread((u) => u + 1);
    setSelected(null);
    setDetail(null);
  }

  async function send() {
    if (!detail || !draft.trim()) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(`/api/inbox/${detail.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: draft }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Send failed");
      setDetail({
        ...detail,
        sentReplies: [...detail.sentReplies, { id: data.sent.id, fromEmail: data.sent.fromEmail, bodyText: draft.trim(), sentAt: data.sent.sentAt }],
      });
      setItems((prev) => prev.map((i) => (i.id === detail.id ? { ...i, repliedByUs: true } : i)));
      setDraft("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Send failed");
    } finally {
      setSending(false);
    }
  }

  const RemoveButton = () =>
    detail ? (
      detail.suppressed ? (
        <span className="ml-auto rounded bg-slate-100 px-2.5 py-1.5 text-xs font-medium text-slate-500">Suppressed · never emailed again</span>
      ) : (
        <button
          onClick={removeContact}
          disabled={removing}
          className="ml-auto rounded-lg border border-red-200 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {removing ? "Suppressing…" : "Suppress"}
        </button>
      )
    ) : null;

  const tabs: { key: View; label: string }[] = [
    { key: "all", label: "All mail" },
    { key: "leads", label: "Lead replies" },
    { key: "unread", label: `Unread${unread ? ` (${unread})` : ""}` },
    { key: "spam", label: "Spam" },
    { key: "archived", label: "Archived" },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-slate-200 bg-white p-0.5">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setView(t.key)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium ${view === t.key ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <select
          value={mailbox}
          onChange={(e) => setMailbox(e.target.value)}
          className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
          aria-label="Filter by mailbox"
        >
          <option value="">All mailboxes ({mailboxes.length})</option>
          {mailboxes.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(q.trim());
          }}
          className="flex-1 min-w-[180px]"
        >
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search sender, subject or text…"
            className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm"
          />
        </form>
        <button
          onClick={() => sync()}
          disabled={syncing}
          className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          {syncing ? "Checking mailboxes…" : "Refresh"}
        </button>
        <button
          onClick={() => sync(30)}
          disabled={syncing}
          title="Re-read the last 30 days of every mailbox to pick up older replies"
          className="h-9 rounded-lg px-3 text-sm font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-50"
        >
          Load older replies
        </button>
      </div>
      {syncNote ? <p className="text-xs text-slate-500">{syncNote}</p> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(320px,420px)_1fr]">
        {/* List */}
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          {loading ? (
            <p className="p-6 text-sm text-slate-500">Loading…</p>
          ) : items.length === 0 ? (
            <div className="p-8 text-center">
              <p className="text-sm font-medium text-slate-700">No replies here yet</p>
              <p className="mt-1 text-xs text-slate-500">
                Mail from all your mailboxes, including Spam, shows up here. Only warm-up mail between your own mailboxes is left out.
              </p>
            </div>
          ) : (
            <ul className="max-h-[70vh] divide-y divide-slate-100 overflow-y-auto">
              {items.map((i) => (
                <li key={i.id}>
                  <button
                    onClick={() => open(i.id)}
                    className={`block w-full px-4 py-3 text-left transition ${selected === i.id ? "bg-brand-50" : "hover:bg-slate-50"}`}
                  >
                    <div className="flex items-baseline gap-2">
                      {!i.isRead ? <span className="h-2 w-2 shrink-0 rounded-full bg-brand-500" aria-label="Unread" /> : null}
                      <span className={`truncate text-sm ${i.isRead ? "text-slate-700" : "font-semibold text-slate-900"}`}>
                        {displayName(i)}
                      </span>
                      <span className="ml-auto shrink-0 text-xs text-slate-400">{when(i.receivedAt)}</span>
                    </div>
                    <p className={`mt-0.5 truncate text-sm ${i.isRead ? "text-slate-600" : "font-medium text-slate-800"}`}>
                      {i.subject || "(no subject)"}
                    </p>
                    {i.snippet ? <p className="mt-0.5 truncate text-xs text-slate-500">{i.snippet}</p> : null}
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {i.mailbox ? (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">to {i.mailbox}</span>
                      ) : null}
                      <KindBadges kind={i.kind} folder={i.folder} />
                      {i.optOut ? (
                        <span className="rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700">Opt-out</span>
                      ) : null}
                      {i.campaignName ? (
                        <span className="rounded bg-violet-50 px-1.5 py-0.5 text-[11px] text-violet-700">{i.campaignName}</span>
                      ) : null}
                      {i.repliedByUs ? (
                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-700">answered</span>
                      ) : null}
                    </div>
                  </button>
                </li>
              ))}
              {nextBefore ? (
                <li>
                  <button onClick={() => load({ append: true })} className="w-full px-4 py-3 text-sm font-medium text-brand-700 hover:bg-slate-50">
                    Load more
                  </button>
                </li>
              ) : null}
            </ul>
          )}
        </div>

        {/* Reader */}
        <div className="min-h-[300px] rounded-xl border border-slate-200 bg-white">
          {!selected ? (
            <div className="flex h-full min-h-[300px] items-center justify-center p-8 text-sm text-slate-500">
              Pick a reply to read it and answer from the same mailbox.
            </div>
          ) : detailLoading || !detail ? (
            <p className="p-6 text-sm text-slate-500">{error ?? "Opening…"}</p>
          ) : (
            <div className="flex h-full flex-col">
              <div className="border-b border-slate-100 px-6 py-4">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <h2 className="text-lg font-semibold text-slate-900">{detail.subject || "(no subject)"}</h2>
                    <p className="mt-1 text-sm text-slate-600">
                      <span className="font-medium text-slate-800">{detail.fromName || detail.sender}</span>{" "}
                      <span className="text-slate-500">&lt;{detail.sender}&gt;</span>
                    </p>
                    <p className="text-xs text-slate-500">
                      to {detail.mailbox ?? "unknown mailbox"} · {new Date(detail.receivedAt).toLocaleString()}
                    </p>
                    <div className="mt-1.5 flex gap-1.5">
                      <KindBadges kind={detail.kind} folder={detail.folder} />
                    </div>
                  </div>
                  <div className="flex gap-1">
                    <button onClick={() => markUnread(detail.id)} className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100">
                      Mark unread
                    </button>
                    <button
                      onClick={() => archive(detail.id, !detail.archived)}
                      className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
                    >
                      {detail.archived ? "Move to inbox" : "Archive"}
                    </button>
                  </div>
                </div>
                {detail.original ? (
                  <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    Reply to{" "}
                    {detail.original.campaign ? (
                      <Link href={`/campaigns/${detail.original.campaign.id}`} className="font-medium text-brand-700 hover:underline">
                        {detail.original.campaign.name}
                      </Link>
                    ) : (
                      "a campaign"
                    )}
                    {detail.original.subject ? <> · “{detail.original.subject}”</> : null}
                    {detail.original.sentAt ? <> · sent {new Date(detail.original.sentAt).toLocaleDateString()}</> : null}
                    {detail.original.lead ? (
                      <>
                        {" "}
                        · Lead: {[detail.original.lead.firstName, detail.original.lead.lastName].filter(Boolean).join(" ")}
                        {detail.original.lead.practiceName ? `, ${detail.original.lead.practiceName}` : ""}
                        {detail.original.lead.phone ? ` · ${detail.original.lead.phone}` : ""}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
                {detail.bodyMissing ? (
                  <p className="text-sm italic text-slate-500">
                    This reply was recorded before the inbox existed, so its text was not saved. Click “Load older replies” to fetch it.
                  </p>
                ) : (
                  <>
                    <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800">
                      {(showQuoted ? detail.fullBody : detail.body) || "(empty message)"}
                    </div>
                    {detail.fullBody && detail.body !== detail.fullBody ? (
                      <button onClick={() => setShowQuoted((s) => !s)} className="text-xs font-medium text-slate-500 hover:text-slate-700">
                        {showQuoted ? "Hide quoted text" : "Show quoted text"}
                      </button>
                    ) : null}
                  </>
                )}

                {detail.optOut && !detail.suppressed ? (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3">
                    <p className="flex-1 text-sm text-red-800">
                      This reply looks like an opt-out request (unsubscribe / no thanks). Suppress them so Leo never emails them again.
                    </p>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                  {detail.canReply ? (
                    <button
                      onClick={() => replyBox.current?.focus()}
                      className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-semibold text-white hover:bg-brand-700"
                    >
                      Reply
                    </button>
                  ) : null}
                  <RemoveButton />
                </div>

                {detail.sentReplies.map((s) => (
                  <div key={s.id} className="ml-6 rounded-lg border border-emerald-100 bg-emerald-50/60 px-4 py-3">
                    <p className="text-xs text-emerald-800">
                      You replied from {s.fromEmail} · {new Date(s.sentAt).toLocaleString()}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{s.bodyText}</p>
                  </div>
                ))}

                {detail.history.length ? (
                  <div className="border-t border-slate-100 pt-3">
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Earlier from this sender</p>
                    <ul className="space-y-1">
                      {detail.history.map((h) => (
                        <li key={h.id}>
                          <button onClick={() => open(h.id)} className="w-full truncate text-left text-xs text-slate-600 hover:text-brand-700">
                            {new Date(h.receivedAt).toLocaleDateString()} · {h.subject || "(no subject)"} — {h.snippet ?? ""}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>

              <div className="border-t border-slate-100 px-6 py-4">
                {detail.canReply ? (
                  <>
                    <textarea
                      ref={replyBox}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      rows={5}
                      placeholder={`Reply to ${detail.fromName || detail.sender} from ${detail.mailbox}…`}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand-400 focus:outline-none focus:ring-4 focus:ring-brand-100"
                    />
                    <div className="mt-2 flex items-center gap-3">
                      <button
                        onClick={send}
                        disabled={sending || !draft.trim()}
                        className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
                      >
                        {sending ? "Sending…" : "Send reply"}
                      </button>
                      <span className="text-xs text-slate-500">Sent from {detail.mailbox} in the same thread, with its signature.</span>
                    </div>
                    {error ? <p className="mt-2 text-sm text-red-600">{error}</p> : null}
                  </>
                ) : (
                  <div className="flex items-center gap-3">
                    <p className="text-xs text-slate-500">Reply from the mailbox itself; this one cannot send from Leo.</p>
                  </div>
                )}
                {notice ? <p className="mt-2 text-sm text-emerald-700">{notice}</p> : null}
                {!detail.canReply && error ? <p className="mt-2 text-sm text-red-600">{error}</p> : null}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
