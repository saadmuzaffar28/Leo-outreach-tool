"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "@/components/modal";
import { Alert, Button, Select, TextInput } from "@/components/ui";

type BatchData = {
  id: string;
  filename: string;
  total: number;
  queued: number;
  running: number;
  completed: number;
  valid: number;
  invalid: number;
  risky: number;
  catchAll: number;
  unknown: number;
  failed: number;
  status: string;
  completedAt: string | null;
  createdAt: string;
};

type GroupOption = { id: string; name: string; contactCount: number };

type ImportResult = {
  batchId: string;
  group: { id: string; name: string };
  processed: number;
  added: number;
  reused: number;
  addedToGroup: number;
  alreadyInGroup: number;
  valid: number;
  catchAll: number;
  invalidExcluded: number;
  riskyExcluded: number;
  unknownExcluded: number;
  noResultExcluded: number;
};

const BADGE: Record<string, string> = {
  pending: "bg-slate-100 text-slate-600 ring-slate-200",
  running: "bg-brand-50 text-brand-700 ring-brand-200",
  completed: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  cancelled: "bg-red-50 text-red-700 ring-red-200",
  failed: "bg-red-50 text-red-700 ring-red-200",
};

const TERMINAL = new Set(["completed", "cancelled", "failed"]);

/**
 * Follows one verification batch to completion and offers to add its eligible
 * results (VALID + CATCH_ALL) to a Lead Group.
 *
 * Shows the live counters while a batch runs, then a per-status summary when
 * it completes, with an "Add Valid + Catch-All Leads to Group" button (only
 * when there is anything eligible) or the no-eligible notice otherwise. A
 * recent-batches list lets the user reopen any batch's summary after a
 * reload — eligibility never changes, so the import is safe to repeat.
 */
export function BatchGroupImport({
  batchId,
  onSelectBatch,
}: {
  batchId: string | null;
  onSelectBatch: (batchId: string | null) => void;
}) {
  const [batch, setBatch] = useState<BatchData | null>(null);
  const [recent, setRecent] = useState<BatchData[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const statusRef = useRef<string | null>(null);

  // Dialog state.
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<GroupOption[]>([]);
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [groupId, setGroupId] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const loadBatch = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/email-verification/batches/${id}`, { cache: "no-store" });
      if (!res.ok) {
        setBatch(null);
        setLoadError("The batch could not be loaded.");
        return;
      }
      const data = await res.json();
      setBatch(data.batch ?? null);
      statusRef.current = data.batch?.status ?? null;
      setLoadError(null);
    } catch {
      setLoadError("The batch could not be loaded.");
    }
  }, []);

  const loadRecent = useCallback(async () => {
    try {
      const res = await fetch("/api/email-verification/batches?limit=6", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setRecent(data.batches ?? []);
      }
    } catch {
      // keep the last known list
    }
  }, []);

  useEffect(() => {
    void loadRecent();
  }, [loadRecent]);

  // Follow the batch: fetch immediately, then poll while it is still
  // pending/running; stop polling once it lands on a terminal status.
  useEffect(() => {
    if (!batchId) {
      setBatch(null);
      statusRef.current = null;
      return;
    }
    void loadBatch(batchId);
    const timer = setInterval(async () => {
      await loadBatch(batchId);
      if (statusRef.current && TERMINAL.has(statusRef.current)) clearInterval(timer);
    }, 3_000);
    return () => clearInterval(timer);
  }, [batchId, loadBatch]);

  const eligible = batch ? batch.valid + batch.catchAll : 0;

  function openDialog() {
    if (!batch) return;
    setDialogError(null);
    setResult(null);
    // Prefer "existing" only when the user actually has groups.
    setMode(groups.length > 0 ? "existing" : "new");
    setNewGroupName("");
    void (async () => {
      try {
        const res = await fetch("/api/groups", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          const list: GroupOption[] = data.groups ?? [];
          setGroups(list);
          setGroupId((prev) => prev || list[0]?.id || "");
        }
      } catch {
        // keep whatever groups we already have
      }
    })();
    setOpen(true);
  }

  async function confirmAdd() {
    if (!batch) return;
    const body = mode === "existing" ? { groupId } : { newGroupName: newGroupName.trim() };
    if (mode === "new" && !body.newGroupName) {
      setDialogError("Enter a name for the new group.");
      return;
    }
    if (mode === "existing" && !body.groupId) {
      setDialogError("Choose a group.");
      return;
    }
    setSaving(true);
    setDialogError(null);
    try {
      const res = await fetch(`/api/email-verification/batches/${batch.id}/add-to-group`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        setDialogError(String(data.error ?? "The leads could not be added to the group"));
        return;
      }
      setResult(data.summary as ImportResult);
      setOpen(false);
      void loadRecent();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : "The leads could not be added to the group");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {batchId ? (
        <div className="rounded-xl border border-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 p-5">
            <div className="flex items-center gap-3">
              <h2 className="text-sm font-semibold text-slate-900">Verification batch</h2>
              {batch ? (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ring-1 ${BADGE[batch.status] ?? BADGE.pending}`}
                >
                  {batch.status === "completed" ? "Completed" : batch.status}
                </span>
              ) : null}
              <span className="text-xs text-slate-500">{batch?.filename ?? "…"}</span>
            </div>
            <button
              type="button"
              onClick={() => onSelectBatch(null)}
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              aria-label="Close batch view"
            >
              ✕
            </button>
          </div>

          {loadError ? <div className="p-5 text-sm text-red-600">{loadError}</div> : null}

          {batch ? (
            <div className="space-y-4 p-5">
              {batch.status === "pending" ? (
                <p className="text-sm text-slate-600">
                  Batch created — nothing has run yet. Click{" "}
                  <span className="font-medium text-slate-900">Start verification</span> above to begin.
                </p>
              ) : null}

              {batch.status === "running" ? (
                <div>
                  <div className="mb-1 flex items-center justify-between text-xs text-slate-500">
                    <span>
                      {batch.total === 0
                        ? "No addresses"
                        : `${batch.completed} of ${batch.total} verified (${batch.queued} queued · ${batch.running} running)`}
                    </span>
                    <span>{batch.total > 0 ? `${Math.round((batch.completed / batch.total) * 100)}%` : ""}</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-brand-500 transition-all"
                      style={{ width: `${batch.total > 0 ? Math.round((batch.completed / batch.total) * 100) : 0}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {batch.status === "completed" ? (
                <>
                  {/* Per-status summary of the completed batch. */}
                  <div className="grid grid-cols-4 gap-3 sm:grid-cols-8">
                    <SummaryCell label="Total" value={batch.total} />
                    <SummaryCell label="Valid" value={batch.valid} />
                    <SummaryCell label="Catch-all" value={batch.catchAll} />
                    <SummaryCell label="Risky" value={batch.risky} />
                    <SummaryCell label="Invalid" value={batch.invalid} />
                    <SummaryCell label="Unknown" value={batch.unknown} />
                    <SummaryCell label="Failed" value={batch.failed} />
                    <SummaryCell label="Eligible" value={eligible} accent />
                  </div>

                  {eligible > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3">
                      <div>
                        <p className="text-sm font-medium text-emerald-800">
                          {eligible} eligible lead{eligible === 1 ? "" : "s"} available to add to a group.
                        </p>
                        <p className="mt-0.5 text-xs text-emerald-700">
                          Catch-all addresses are included intentionally — the server accepted them, so they are worth
                          following up. Invalid, risky, unknown and failed results are never added.
                        </p>
                      </div>
                      <Button onClick={openDialog} variant="primary">
                        Add Valid + Catch-All Leads to Group
                      </Button>
                    </div>
                  ) : (
                    <p className="text-sm text-slate-500">No eligible leads are available to add to a group.</p>
                  )}
                </>
              ) : null}

              {batch.status === "cancelled" || batch.status === "failed" ? (
                <p className="text-sm text-slate-500">
                  This batch was {batch.status} and cannot be added to a group.
                </p>
              ) : null}

              {/* Post-import result summary (one per import). */}
              {result ? (
                <Alert kind="success">
                  <p className="font-medium">
                    {`${result.processed} eligible lead${result.processed === 1 ? "" : "s"} processed into "${
                      result.group.name
                    }".`}
                  </p>
                  <dl className="mt-1 space-y-0.5 text-xs">
                    <div className="flex justify-between gap-4">
                      <dt>Added</dt>
                      <dd>{result.added}</dd>
                      <dt>Already existed</dt>
                      <dd>{result.reused}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Added to group</dt>
                      <dd>{result.addedToGroup}</dd>
                      <dt>Already in group</dt>
                      <dd>{result.alreadyInGroup}</dd>
                    </div>
                    <div className="flex justify-between gap-4 text-slate-600">
                      <dt>Excluded</dt>
                      <dd>
                        {result.invalidExcluded} Invalid · {result.riskyExcluded} Risky · {result.unknownExcluded}{" "}
                        Unknown · {result.noResultExcluded} Failed / No Result
                      </dd>
                    </div>
                  </dl>
                </Alert>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Recent batches — reopen a completed summary after a reload. */}
      {recent.length > 0 ? (
        <div className="rounded-xl border border-slate-200">
          <div className="border-b border-slate-100 p-5">
            <h2 className="text-sm font-semibold text-slate-900">Recent batches</h2>
          </div>
          <ul className="divide-y divide-slate-100">
            {recent.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-900">{b.filename}</p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {new Date(b.createdAt).toLocaleDateString()} {new Date(b.createdAt).toLocaleTimeString()} ·{" "}
                    {b.total} addresses{b.valid + b.catchAll > 0 ? ` · ${b.valid + b.catchAll} eligible` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ring-1 ${BADGE[b.status] ?? BADGE.pending}`}
                  >
                    {b.status}
                  </span>
                  <Button variant="secondary" onClick={() => onSelectBatch(b.id)}>
                    View
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Add-to-group dialog. */}
      {batch ? (
        <Modal
          title="Add Valid + Catch-All Leads to Group"
          open={open}
          onClose={() => {
            if (!saving) setOpen(false);
          }}
          footer={
            <>
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button variant="primary" onClick={confirmAdd} disabled={saving}>
                {saving ? "Adding…" : `Add ${eligible} Leads`}
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            <p className="text-sm text-slate-700">
              <span className="font-semibold text-slate-900">{eligible} leads will be added</span> to the group{" "}
              <span className="font-medium">({batch.valid} Valid · {batch.catchAll} Catch-All)</span>.
            </p>
            <p className="text-xs text-slate-500">
              Excluded from this batch: {batch.invalid} Invalid · {batch.risky} Risky · {batch.unknown} Unknown ·{" "}
              {batch.failed} Failed / No Result. Excluded results stay in the report untouched.
            </p>
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
              Catch-all addresses are included intentionally — their servers accept mail for any address, so each one
              still deserves a follow-up. They are not invalid.
            </p>

            <div className="space-y-3 rounded-lg border border-slate-200 p-4">
              <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700">
                <input
                  type="radio"
                  name="group-destination"
                  checked={mode === "existing"}
                  onChange={() => setMode("existing")}
                  className="mt-0.5"
                />
                <span>
                  Add to an existing group
                  <span className="block text-xs text-slate-400">
                    {groups.length === 0 ? "You don't have any groups yet — create one instead." : ""}
                  </span>
                </span>
              </label>
              {mode === "existing" ? (
                <Select
                  value={groupId}
                  onChange={(e) => setGroupId(e.target.value)}
                  disabled={groups.length === 0}
                  aria-label="Existing group"
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name} ({g.contactCount})
                    </option>
                  ))}
                </Select>
              ) : null}

              <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700">
                <input
                  type="radio"
                  name="group-destination"
                  checked={mode === "new"}
                  onChange={() => setMode("new")}
                  className="mt-0.5"
                />
                <span>Create a new group</span>
              </label>
              {mode === "new" ? (
                <TextInput
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="Group name (e.g. COLLAB_REV_BATCH_3)"
                  aria-label="New group name"
                />
              ) : null}
            </div>

            {dialogError ? <Alert kind="error">{dialogError}</Alert> : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

function SummaryCell({ label, value, accent = false }: { label: string; value: number; accent?: boolean }) {
  return (
    <div className={`rounded-lg border px-3 py-2 ${accent ? "border-brand-500 bg-brand-50" : "border-slate-200"}`}>
      <p className="text-[10px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`text-lg font-bold ${accent ? "text-brand-700" : "text-slate-900"}`}>{value}</p>
    </div>
  );
}