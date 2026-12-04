"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { rowsFromCsv } from "@/lib/smtp-bulk";

type Result = { email: string; result: "updated" | "created" | "failed"; error?: string };

/**
 * Upload a CSV of mailbox logins (e.g. Zapmail's app-password export).
 * The file is read in the browser; each login is tested and saved by the server.
 */
export function BulkMailboxUpload() {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<Result[] | null>(null);

  async function onFile(file: File) {
    setError(null);
    setResults(null);
    const parsed = rowsFromCsv(await file.text());
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/smtp/accounts/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: parsed.rows }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Upload failed");
      setResults(data.results);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div className="px-6 pb-6">
      <p className="text-sm text-slate-600">
        Upload a CSV with an <strong>email</strong> column and an <strong>app password</strong> (or password) column, such as
        Zapmail&apos;s app-password export. Each mailbox is tested and connected for sending and reply sync. Existing mailboxes
        keep their campaigns and history; only the login is replaced. New addresses are added as new mailboxes.
      </p>
      <div className="mt-3 flex items-center gap-3">
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onFile(f);
          }}
        />
        <button
          onClick={() => input.current?.click()}
          disabled={busy}
          className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
        >
          {busy ? "Connecting mailboxes…" : "Upload CSV"}
        </button>
        <span className="text-xs text-slate-500">Delete the file from your computer after uploading. Passwords are stored encrypted and never shown again.</span>
      </div>
      {error ? <p className="mt-3 text-sm text-red-600">{error}</p> : null}
      {results ? (
        <div className="mt-4 overflow-x-auto">
          <p className="mb-2 text-sm text-slate-700">
            {results.filter((r) => r.result !== "failed").length} connected · {results.filter((r) => r.result === "failed").length} failed
          </p>
          <table className="w-full text-left text-sm">
            <tbody className="divide-y divide-slate-100">
              {results.map((r) => (
                <tr key={r.email}>
                  <td className="py-2 pr-4 text-slate-800">{r.email}</td>
                  <td className="py-2 pr-4">
                    {r.result === "failed" ? (
                      <span className="rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">Failed</span>
                    ) : (
                      <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                        {r.result === "created" ? "Added & connected" : "Connected"}
                      </span>
                    )}
                  </td>
                  <td className="py-2 text-xs text-slate-500">{r.error ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
