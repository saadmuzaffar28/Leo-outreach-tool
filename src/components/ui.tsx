import React from "react";
import Link from "next/link";
import { Icon, type IconName } from "@/components/icons";

export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={`rounded-2xl border border-slate-200/90 bg-white shadow-card ${className}`}>
      {children}
    </div>
  );
}

export function CardHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold leading-tight tracking-tight text-slate-900">
          {title}
        </h3>
        {description ? <p className="mt-1 text-[13px] text-slate-500">{description}</p> : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-slate-900">
          {title}
        </h1>
        {description ? <p className="mt-1 text-[13.5px] text-slate-500">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";
type ButtonSize = "sm" | "md";

const buttonStyles: Record<ButtonVariant, string> = {
  primary:
    "bg-brand-600 text-white shadow-sm hover:bg-brand-700 active:bg-brand-800 focus-visible:ring-brand-500/50",
  secondary:
    "border border-slate-200 bg-white text-slate-700 shadow-sm hover:border-slate-300 hover:bg-slate-50 active:bg-slate-100",
  danger: "bg-red-600 text-white shadow-sm hover:bg-red-700 active:bg-red-800",
  ghost: "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: "px-2.5 py-1.5 text-[12.5px]",
  md: "px-3.5 py-2 text-[13.5px]",
};

const buttonBase =
  "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50";

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <button
      className={`${buttonBase} ${buttonSizes[size]} ${buttonStyles[variant]} ${className}`}
      {...props}
    />
  );
}

export function ButtonLink({
  href,
  variant = "primary",
  size = "md",
  className = "",
  children,
}: {
  href: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`${buttonBase} ${buttonSizes[size]} ${buttonStyles[variant]} ${className}`}
    >
      {children}
    </Link>
  );
}

export function Label({
  children,
  htmlFor,
}: {
  children: React.ReactNode;
  htmlFor?: string;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className="mb-1.5 block text-[12.5px] font-semibold text-slate-700"
    >
      {children}
    </label>
  );
}

export const inputClass =
  "w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-[13.5px] text-slate-900 shadow-sm transition-colors placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-50 disabled:text-slate-500";

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  const { className = "", ...rest } = props;
  return <input {...rest} className={`${inputClass} ${className}`} />;
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { className = "", ...rest } = props;
  return <textarea {...rest} className={`${inputClass} ${className}`} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  const { className = "", ...rest } = props;
  return <select {...rest} className={`${inputClass} ${className}`} />;
}

type StatusTone = { chip: string; dot: string };

const statusTones: Record<string, StatusTone> = {
  draft: { chip: "bg-slate-50 text-slate-600 ring-slate-200", dot: "bg-slate-400" },
  pending: { chip: "bg-slate-50 text-slate-600 ring-slate-200", dot: "bg-slate-400" },
  queued: { chip: "bg-sky-50 text-sky-700 ring-sky-200", dot: "bg-sky-500" },
  scheduled: { chip: "bg-sky-50 text-sky-700 ring-sky-200", dot: "bg-sky-500" },
  active: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  running: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  enabled: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  connected: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  sent: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  delivered: { chip: "bg-emerald-50 text-emerald-700 ring-emerald-200", dot: "bg-emerald-500" },
  completed: { chip: "bg-sky-50 text-sky-700 ring-sky-200", dot: "bg-sky-500" },
  sending: { chip: "bg-amber-50 text-amber-700 ring-amber-200", dot: "bg-amber-500" },
  paused: { chip: "bg-amber-50 text-amber-700 ring-amber-200", dot: "bg-amber-500" },
  unconfirmed: { chip: "bg-amber-50 text-amber-700 ring-amber-200", dot: "bg-amber-500" },
  stopped: { chip: "bg-slate-50 text-slate-600 ring-slate-200", dot: "bg-slate-400" },
  skipped: { chip: "bg-slate-50 text-slate-500 ring-slate-200", dot: "bg-slate-400" },
  cancelled: { chip: "bg-slate-50 text-slate-500 ring-slate-200", dot: "bg-slate-400" },
  failed: { chip: "bg-red-50 text-red-700 ring-red-200", dot: "bg-red-500" },
  bounced: { chip: "bg-red-50 text-red-700 ring-red-200", dot: "bg-red-500" },
  disconnected: { chip: "bg-red-50 text-red-700 ring-red-200", dot: "bg-red-500" },
  error: { chip: "bg-red-50 text-red-700 ring-red-200", dot: "bg-red-500" },
};

export function StatusBadge({ status }: { status: string }) {
  const tone = statusTones[status] ?? statusTones.draft;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ring-1 ring-inset ${tone.chip}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} />
      {status}
    </span>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  accent = false,
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
  icon?: IconName;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl border p-4 shadow-card transition-shadow hover:shadow-pop ${
        accent ? "border-brand-200 bg-brand-50/50" : "border-slate-200/90 bg-white"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
        {icon ? (
          <span
            className={`rounded-lg p-1.5 ${
              accent ? "bg-brand-100 text-brand-700" : "bg-slate-50 text-slate-400"
            }`}
          >
            <Icon name={icon} className="h-4 w-4" />
          </span>
        ) : null}
      </div>
      <p className="mt-2 text-[26px] font-bold leading-none tracking-tight text-slate-900 tabular-nums">
        {value}
      </p>
      {hint ? <p className="mt-1.5 text-[12px] text-slate-500">{hint}</p> : null}
    </div>
  );
}

export function Avatar({
  name,
  email,
  size = "md",
}: {
  name?: string | null;
  email?: string | null;
  size?: "sm" | "md";
}) {
  const source = (name || email || "?").trim();
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  const letters =
    parts.length > 1 ? `${parts[0][0]}${parts[1][0]}` : source.slice(0, 2);
  const dims = size === "sm" ? "h-7 w-7 text-[10px]" : "h-9 w-9 text-[11px]";
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-slate-600 to-slate-800 font-bold uppercase text-white ${dims}`}
    >
      {letters.toUpperCase()}
    </span>
  );
}

export function Progress({
  value,
  tone = "brand",
  label,
}: {
  value: number;
  tone?: "brand" | "emerald" | "amber" | "red";
  label?: string;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  const tones = {
    brand: "bg-brand-500",
    emerald: "bg-emerald-500",
    amber: "bg-amber-500",
    red: "bg-red-500",
  } as const;
  return (
    <div
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
      className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
    >
      <div
        className={`h-full rounded-full ${tones[tone]} transition-[width] duration-500`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
  icon = "inbox",
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
  icon?: IconName;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-50 text-slate-400 ring-1 ring-inset ring-slate-200">
        <Icon name={icon} className="h-6 w-6" />
      </span>
      <div>
        <p className="text-[14.5px] font-semibold text-slate-800">{title}</p>
        {description ? (
          <p className="mx-auto mt-1 max-w-md text-[13px] text-slate-500">{description}</p>
        ) : null}
      </div>
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

export function Alert({
  kind = "info",
  children,
}: {
  kind?: "info" | "success" | "warning" | "error";
  children: React.ReactNode;
}) {
  const styles =
    kind === "error"
      ? "border-red-200 bg-red-50 text-red-700"
      : kind === "success"
        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
        : kind === "warning"
          ? "border-amber-200 bg-amber-50 text-amber-800"
          : "border-brand-200 bg-brand-50 text-brand-700";
  const icon: IconName = kind === "error" || kind === "warning" ? "alert" : "checkCircle";
  return (
    <div className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px] ${styles}`}>
      <Icon name={icon} className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Shared table shell so every list page keeps the same rhythm. */
export function Table({ children }: { children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="data-table">{children}</table>
    </div>
  );
}
