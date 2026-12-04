"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { NavIcon, type IconName } from "@/components/nav-icons";

type NavItem = { href: string; label: string; icon: IconName; match?: string[] };
type NavSection = { title: string; items: NavItem[] };

const NAV: NavSection[] = [
  {
    title: "Overview",
    items: [{ href: "/dashboard", label: "Dashboard", icon: "dashboard" }],
  },
  {
    title: "Mail",
    items: [
      { href: "/inbox", label: "Inbox", icon: "inbox" },
      { href: "/sent", label: "Sent", icon: "sent" },
      { href: "/opened", label: "Opened", icon: "opened" },
      { href: "/bounces", label: "Bounces", icon: "bounces" },
    ],
  },
  {
    title: "Contacts",
    items: [
      { href: "/leads", label: "Leads", icon: "leads" },
      { href: "/verification", label: "Verify emails", icon: "verify" },
    ],
  },
  {
    title: "Engagement",
    items: [
      { href: "/campaigns", label: "Email campaigns", icon: "campaigns" },
      { href: "/templates", label: "Templates", icon: "templates" },
      { href: "/sms", label: "SMS", icon: "sms" },
    ],
  },
  {
    title: "Deliverability",
    items: [
      { href: "/mailboxes", label: "Mailboxes", icon: "mailboxes" },
      { href: "/warmup", label: "Warm-up", icon: "warmup" },
    ],
  },
];

const ALL_ITEMS: NavItem[] = [
  ...NAV.flatMap((s) => s.items),
  { href: "/settings", label: "Settings", icon: "settings" },
];

function isActive(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(href + "/");
}

function initials(email?: string | null) {
  if (!email) return "?";
  const name = email.split("@")[0].replace(/[^a-zA-Z]/g, " ").trim();
  const parts = name.split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || email[0].toUpperCase();
}

const COLLAPSE_KEY = "leo.sidebar.collapsed";

export function AppShell({ email, children }: { email?: string | null; children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [unread, setUnread] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      /* storage unavailable: keep default */
    }
  }, []);

  useEffect(() => {
    setMobileOpen(false);
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  function toggleCollapsed() {
    setCollapsed((c) => {
      const next = !c;
      try {
        window.localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  async function signOut() {
    setSigningOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      router.push("/login");
      router.refresh();
    }
  }

  const current = useMemo(
    () => ALL_ITEMS.filter((i) => isActive(pathname, i.href)).sort((a, b) => b.href.length - a.href.length)[0],
    [pathname],
  );
  const section = NAV.find((s) => s.items.some((i) => i.href === current?.href))?.title ?? (current ? "Account" : "");

  const matches = query.trim()
    ? ALL_ITEMS.filter((i) => i.label.toLowerCase().includes(query.trim().toLowerCase()))
    : [];

  const sidebar = (mobile: boolean) => {
    const slim = collapsed && !mobile;
    return (
      <div className="flex h-full flex-col bg-sidebar text-slate-300">
        {/* Brand */}
        <div className={`flex h-16 shrink-0 items-center border-b border-white/5 ${slim ? "justify-center px-2" : "gap-3 px-5"}`}>
          <Link href="/dashboard" className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-brand-400 to-brand-700 text-sm font-black text-white shadow-lg shadow-brand-900/40">
              LO
            </span>
            {!slim ? (
              <span className="leading-tight">
                <span className="block text-[15px] font-semibold text-white">Leo Outreach</span>
                <span className="block text-[11px] font-medium uppercase tracking-wider text-slate-500">CRM Suite</span>
              </span>
            ) : null}
          </Link>
          {mobile ? (
            <button
              onClick={() => setMobileOpen(false)}
              className="ml-auto rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-white"
              aria-label="Close menu"
            >
              <NavIcon name="close" />
            </button>
          ) : null}
        </div>

        {/* Primary action */}
        <div className={`shrink-0 pt-5 ${slim ? "px-2" : "px-4"}`}>
          <Link
            href="/campaigns/new"
            title="New campaign"
            className={`flex items-center justify-center gap-2 rounded-lg bg-brand-600 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-brand-500 ${slim ? "px-0" : "px-3"}`}
          >
            <NavIcon name="plus" className="h-4 w-4" />
            {!slim ? "New campaign" : null}
          </Link>
        </div>

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto px-3 py-5" aria-label="Main">
          {NAV.map((s) => (
            <div key={s.title} className="mb-6 last:mb-0">
              {!slim ? (
                <p className="mb-2 px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{s.title}</p>
              ) : (
                <div className="mx-auto mb-2 h-px w-6 bg-white/10" />
              )}
              <ul className="space-y-0.5">
                {s.items.map((item) => {
                  const active = current?.href === item.href;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        title={slim ? item.label : undefined}
                        aria-current={active ? "page" : undefined}
                        className={`group relative flex items-center rounded-lg text-sm font-medium transition ${
                          slim ? "justify-center px-0 py-2.5" : "gap-3 px-3 py-2"
                        } ${
                          active
                            ? "bg-white/10 text-white"
                            : "text-slate-400 hover:bg-white/5 hover:text-slate-100"
                        }`}
                      >
                        {active ? (
                          <span className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-brand-400" />
                        ) : null}
                        <NavIcon
                          name={item.icon}
                          className={`h-[18px] w-[18px] shrink-0 ${active ? "text-brand-300" : "text-slate-500 group-hover:text-slate-300"}`}
                        />
                        {!slim ? item.label : null}
                        {item.href === "/inbox" && unread > 0 ? (
                          <span
                            className={`rounded-full bg-brand-500 text-[11px] font-semibold leading-none text-white ${
                              slim ? "absolute right-2 top-1.5 px-1.5 py-0.5" : "ml-auto px-2 py-1"
                            }`}
                          >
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

        {/* Footer */}
        <div className={`shrink-0 border-t border-white/5 p-3 ${slim ? "space-y-1" : ""}`}>
          <Link
            href="/settings"
            title={slim ? "Settings" : undefined}
            aria-current={current?.href === "/settings" ? "page" : undefined}
            className={`flex items-center rounded-lg text-sm font-medium transition ${slim ? "justify-center py-2.5" : "gap-3 px-3 py-2"} ${
              current?.href === "/settings" ? "bg-white/10 text-white" : "text-slate-400 hover:bg-white/5 hover:text-slate-100"
            }`}
          >
            <NavIcon name="settings" className="h-[18px] w-[18px] shrink-0 text-slate-500" />
            {!slim ? "Settings" : null}
          </Link>
          {!mobile ? (
            <button
              onClick={toggleCollapsed}
              className={`mt-1 flex w-full items-center rounded-lg text-sm font-medium text-slate-500 transition hover:bg-white/5 hover:text-slate-200 ${slim ? "justify-center py-2.5" : "gap-3 px-3 py-2"}`}
              aria-label={slim ? "Expand sidebar" : "Collapse sidebar"}
              title={slim ? "Expand sidebar" : undefined}
            >
              <NavIcon name={slim ? "expand" : "collapse"} className="h-[18px] w-[18px] shrink-0" />
              {!slim ? "Collapse" : null}
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-canvas">
      {/* Desktop sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-30 hidden border-r border-black/5 transition-[width] duration-200 lg:block ${
          collapsed ? "w-[76px]" : "w-64"
        }`}
      >
        {sidebar(false)}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-72 shadow-2xl">{sidebar(true)}</aside>
        </div>
      ) : null}

      <div className={`transition-[padding] duration-200 ${collapsed ? "lg:pl-[76px]" : "lg:pl-64"}`}>
        {/* Top bar */}
        <header className="sticky top-0 z-20 flex h-16 items-center gap-4 border-b border-slate-200/80 bg-white/85 px-4 backdrop-blur-md sm:px-6 lg:px-8">
          <button
            onClick={() => setMobileOpen(true)}
            className="-ml-1 rounded-lg p-2 text-slate-500 hover:bg-slate-100 lg:hidden"
            aria-label="Open menu"
          >
            <NavIcon name="menu" />
          </button>

          <div className="min-w-0">
            {section ? (
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{section}</p>
            ) : null}
            <p className="truncate text-sm font-semibold text-slate-900">{current?.label ?? "Leo Outreach"}</p>
          </div>

          {/* Quick jump */}
          <div className="relative ml-auto hidden w-full max-w-xs md:block">
            <NavIcon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matches[0]) {
                  router.push(matches[0].href);
                  setQuery("");
                }
                if (e.key === "Escape") setQuery("");
              }}
              placeholder="Jump to…"
              aria-label="Jump to page"
              className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-brand-400 focus:bg-white focus:outline-none focus:ring-4 focus:ring-brand-100"
            />
            {matches.length ? (
              <ul className="absolute left-0 right-0 top-11 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 shadow-xl">
                {matches.map((m) => (
                  <li key={m.href}>
                    <Link
                      href={m.href}
                      onClick={() => setQuery("")}
                      className="flex items-center gap-3 px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
                    >
                      <NavIcon name={m.icon} className="h-4 w-4 text-slate-400" />
                      {m.label}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* User menu */}
          <div ref={menuRef} className="relative ml-auto md:ml-0">
            <button
              onClick={() => setMenuOpen((o) => !o)}
              className="flex items-center gap-2.5 rounded-lg py-1 pl-1 pr-2 hover:bg-slate-100"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-gradient-to-br from-brand-500 to-violet-600 text-xs font-bold text-white">
                {initials(email)}
              </span>
              <span className="hidden max-w-[180px] truncate text-sm font-medium text-slate-700 sm:block">{email}</span>
              <NavIcon name="chevronDown" className="hidden h-4 w-4 text-slate-400 sm:block" />
            </button>
            {menuOpen ? (
              <div role="menu" className="absolute right-0 top-12 w-60 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
                <div className="border-b border-slate-100 px-4 py-3">
                  <p className="text-xs text-slate-500">Signed in as</p>
                  <p className="truncate text-sm font-medium text-slate-900">{email}</p>
                </div>
                <Link role="menuitem" href="/settings" className="flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50">
                  <NavIcon name="settings" className="h-4 w-4 text-slate-400" /> Settings
                </Link>
                <button
                  role="menuitem"
                  onClick={signOut}
                  disabled={signingOut}
                  className="flex w-full items-center gap-3 border-t border-slate-100 px-4 py-2.5 text-left text-sm text-red-600 hover:bg-red-50 disabled:opacity-60"
                >
                  <NavIcon name="logout" className="h-4 w-4" /> {signingOut ? "Signing out…" : "Sign out"}
                </button>
              </div>
            ) : null}
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1400px] px-4 py-8 sm:px-6 lg:px-8">{children}</main>
      </div>
    </div>
  );
}
