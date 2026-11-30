"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const SMS_NAV = [
  { href: "/sms", label: "Dashboard" },
  { href: "/sms/campaigns", label: "Campaigns" },
  { href: "/sms/inbox", label: "Inbox" },
  { href: "/sms/contacts", label: "Contacts" },
  { href: "/sms/analytics", label: "Analytics" },
];

export function SmsSubnav() {
  const pathname = usePathname() ?? "";
  return (
    <nav
      className="mb-8 inline-flex flex-wrap gap-1 rounded-xl border border-slate-200/80 bg-white p-1 shadow-card"
      aria-label="SMS"
    >
      {SMS_NAV.map((item) => {
        const active = item.href === "/sms" ? pathname === "/sms" : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded-lg bg-brand-600 px-4 py-1.5 text-sm font-semibold text-white"
                : "rounded-lg px-4 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            }
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
