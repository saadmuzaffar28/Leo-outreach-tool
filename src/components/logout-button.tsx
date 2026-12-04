"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui";
import { Icon } from "@/components/icons";

export function LogoutButton({ iconOnly = false }: { iconOnly?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function logout() {
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      router.push("/login");
      router.refresh();
    }
  }

  if (iconOnly) {
    return (
      <button
        type="button"
        onClick={logout}
        disabled={busy}
        title="Sign out"
        aria-label="Sign out"
        className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-white hover:text-slate-700 disabled:opacity-50"
      >
        <Icon name="logout" className="h-[17px] w-[17px]" />
      </button>
    );
  }

  return (
    <Button variant="ghost" onClick={logout} disabled={busy}>
      {busy ? "Signing out…" : "Sign out"}
    </Button>
  );
}
