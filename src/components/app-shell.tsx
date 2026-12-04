"use client";

import Link from "next/link";
import { BrandMark, BrandWordmark } from "@/components/brand-logo";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { LogoutButton } from "@/components/logout-button";

type NavItem = { href: string; label: string; icon: IconName };
type NavGroup = { label: string; items: NavItem[] };

const GROUPS: NavGroup[] = [
  {
    label: "Overview",
    items: [{ href: "/dashboard", label: "Dashboard", icon: "dashboard" }],
  },
  {
    label: "Mail",
    items: [
      { href: "/inbox", label: "Inbox", icon: "inbox" },
      { href: "/sent", label: "Sent", icon: "send" },
      { href: "/opened", label: "Opened", icon: "opened" },
      { href: "/bounces", label: "Bounces", icon: "bounces" },
    ],
  },
  {
    label: "Outreach",
    items: [
      { href: "/leads", label: "Leads", icon: "leads" },
      { href: "/campaigns", label: "Campaigns", icon: "campaigns" },
      { href: "/sms", label: "SMS", icon: "sms" },
      { href: "/templates", label: "Templates", icon: "templates" },
      { href: "/verification", label: "Verification", icon: "verify" },
    ],
  },
  {
    label: "Deliverability",
    items: [
      { href: "/warmup", label: "Warm-up", icon: "warmup" },
      { href: "/mailboxes", label: "Mailboxes", icon: "mailboxes" },
    ],
  },
];

/** Longest-prefix match so /campaigns/new still highlights Campaigns. */
function titleFor(pathname: string) {
  const all = [
    ...GROUPS.flatMap((g) => g.items),
    { href: "/settings", label: "Settings", icon: "settings" as IconName },
  ];
  const match = all
    .filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return match?.label ?? "Dashboard";
}

function isActive(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

function initials(email?: string | null) {
  if (!email) return "LO";
  const local = email.split("@")[0] ?? "";
  const parts = local.split(/[._-]/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : local.slice(0, 2);
  return letters.toUpperCase();
}

export function AppShell({
  email,
  children,
}: {
  email?: string | null;
  children: React.ReactNode;
}) {
  const pathname = usePathname() ?? "/dashboard";
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pageTitle = titleFor(pathname);
  const [unread, setUnread] = useState(0);

  // Unread lead replies across all mailboxes, for the Inbox badge.
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/inbox/count", { cache: "no-store" });
        if (res.ok && alive) setUnread(((await res.json()) as { unread: number }).unread);
      } catch {
        /* offline: keep the last count */
      }
    };
    poll();
    const t = setInterval(poll, 120_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [pathname]);

  // Close the mobile drawer whenever navigation happens.
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  // Escape closes the drawer, and the body must not scroll behind it.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [drawerOpen]);

  const sidebar = (
    <div className="flex h-full flex-col bg-white">
      <div className="flex h-16 shrink-0 items-center gap-2.5 px-5">
        <BrandMark className="h-10 w-10 shrink-0" />
        <span className="min-w-0">
          <BrandWordmark className="block truncate text-[18px]" />
          <span className="block text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Outreach
          </span>
        </span>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-4" aria-label="Main">
        {GROUPS.map((group) => (
          <div key={group.label} className="mb-5">
            <p className="mb-1.5 px-2.5 text-[10px] font-bold uppercase tracking-[0.09em] text-slate-400">
              {group.label}
            </p>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = isActive(pathname, item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={`group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium transition-colors duration-150 ${
                        active
                          ? "bg-brand-50 text-brand-700"
                          : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                      }`}
                    >
                      <Icon
                        name={item.icon}
                        className={`h-[18px] w-[18px] shrink-0 ${
                          active ? "text-brand-600" : "text-slate-400 group-hover:text-slate-600"
                        }`}
                      />
                      {item.label}
                      {item.href === "/inbox" && unread > 0 ? (
                        <span className="ml-auto rounded-full bg-brand-600 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                          {unread > 99 ? "99+" : unread}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="shrink-0 border-t border-slate-100 p-3">
        <Link
          href="/settings"
          className={`mb-2 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium transition-colors ${
            isActive(pathname, "/settings")
              ? "bg-brand-50 text-brand-700"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <Icon
            name="settings"
            className={`h-[18px] w-[18px] ${isActive(pathname, "/settings") ? "text-brand-600" : "text-slate-400"}`}
          />
          Settings
        </Link>

        <div className="flex items-center gap-2.5 rounded-xl bg-slate-50 p-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-600 text-[11px] font-bold text-white">
            {initials(email)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-semibold text-slate-800">
              {email ?? "Signed in"}
            </span>
            <span className="block text-[11px] text-slate-500">Administrator</span>
          </span>
          <LogoutButton iconOnly />
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[248px] border-r border-slate-200 lg:block">
        {sidebar}
      </aside>

      {/* Mobile drawer */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 h-full w-full cursor-default bg-slate-900/40 backdrop-blur-[2px]"
            onClick={() => setDrawerOpen(false)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
            className="relative h-full w-[264px] animate-fade-in border-r border-slate-200 shadow-pop"
          >
            {sidebar}
          </div>
        </div>
      ) : null}

      <div className="lg:pl-[248px]">
        <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/85 backdrop-blur-md">
          <div className="flex h-16 items-center gap-3 px-4 sm:px-6 lg:px-8">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="-ml-1 rounded-lg p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 lg:hidden"
              aria-label="Open navigation"
            >
              <Icon name="menu" className="h-5 w-5" />
            </button>

            <div className="min-w-0 flex-1">
              <p className="hidden text-[11px] font-medium uppercase tracking-wider text-slate-400 sm:block">
                Workspace
              </p>
              <h1 className="truncate text-[15px] font-semibold tracking-tight text-slate-900">
                {pageTitle}
              </h1>
            </div>

            {/* Real search: routes into the lead list with a query string. */}
            <form action="/leads" method="GET" className="hidden md:block">
              <input type="hidden" name="tab" value="email" />
              <label className="relative block">
                <span className="sr-only">Search leads</span>
                <Icon
                  name="search"
                  className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                />
                <input
                  name="q"
                  type="search"
                  placeholder="Search leads…"
                  className="w-56 rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-[13px] text-slate-700 placeholder:text-slate-400 transition-colors focus:border-brand-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-brand-500/20 xl:w-64"
                />
              </label>
            </form>

            <Link
              href="/settings"
              className="rounded-lg p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
              aria-label="Settings"
            >
              <Icon name="settings" className="h-[18px] w-[18px]" />
            </Link>
            <span
              className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-600 text-[11px] font-bold text-white ring-2 ring-white"
              title={email ?? undefined}
            >
              {initials(email)}
            </span>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] animate-fade-up px-4 py-6 sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
