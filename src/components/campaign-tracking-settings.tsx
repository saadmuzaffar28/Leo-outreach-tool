"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Alert } from "@/components/ui";

/**
 * Per-campaign tracking switches, editable after creation. Both flags are read
 * by the send worker on every tick, so a change applies to the next send loop.
 *
 * IMPORTANT (shown to the operator): the per-recipient tracking token is
 * minted when the campaign STARTS. Turning tracking on after that only affects
 * recipients seeded from then on — already-seeded recipients without a token
 * are not retro-fitted.
 */
export function CampaignTrackingSettings({
  campaignId,
  trackingEnabled,
  linkTrackingEnabled,
  globalOpen,
  globalLink,
  hasTokens,
}: {
  campaignId: string;
  trackingEnabled: boolean;
  linkTrackingEnabled: boolean;
  globalOpen: boolean;
  globalLink: boolean;
  hasTokens: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(trackingEnabled);
  const [link, setLink] = useState(linkTrackingEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const dirty = open !== trackingEnabled || link !== linkTrackingEnabled;

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trackingEnabled: open, linkTrackingEnabled: link }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not update tracking");
      setSaved(true);
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 px-6 py-4">
      {error ? <Alert kind="error">{error}</Alert> : null}
      {saved ? <Alert kind="info">Tracking settings saved.</Alert> : null}

      <label className="flex items-start gap-2 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={open}
          onChange={(e) => {
            setOpen(e.target.checked);
            setSaved(false);
          }}
          className="mt-0.5 h-4 w-4 rounded border-slate-300"
        />
        <span>
          Open tracking
          {!globalOpen ? <span className="text-xs text-slate-400"> (off globally)</span> : null}
        </span>
      </label>

      <label className="flex items-start gap-2 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={link}
          onChange={(e) => {
            setLink(e.target.checked);
            setSaved(false);
          }}
          className="mt-0.5 h-4 w-4 rounded border-slate-300"
        />
        <span>
          Link tracking
          {!globalLink ? (
            <span className="text-xs text-slate-400"> (off globally — set LINK_TRACKING_ENABLED)</span>
          ) : null}
        </span>
      </label>

      {!hasTokens ? (
        <p className="text-xs text-amber-700">
          This campaign started with tracking off, so its existing recipients have no tracking token.
          Turning tracking on now only applies to recipients seeded after the next start.
        </p>
      ) : null}

      <div className="flex items-center gap-2">
        <Button onClick={save} disabled={busy || !dirty}>
          {busy ? "Saving…" : "Save tracking"}
        </Button>
        {!dirty ? <span className="text-xs text-slate-400">No changes</span> : null}
      </div>
    </div>
  );
}
