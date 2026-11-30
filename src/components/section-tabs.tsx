import Link from "next/link";

export interface SectionTab {
  key: string;
  label: string;
}

/**
 * Extra query parameters to carry across tab links (e.g. a range filter). Any
 * entry with an `undefined` value is dropped so the URL stays clean.
 */
export type SectionQuery = Record<string, string | undefined>;

export function SectionTabs({
  baseUrl,
  tabs,
  active,
  query,
}: {
  baseUrl: string;
  tabs: SectionTab[];
  active: string;
  query?: SectionQuery;
}) {
  const extra = Object.entries(query ?? {})
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`)
    .join("&");
  return (
    <div className="mb-6 inline-flex gap-1 rounded-xl border border-slate-200/80 bg-white p-1 shadow-card">
      {tabs.map((t, i) => {
        const params = [i === 0 ? "" : `tab=${t.key}`, extra].filter(Boolean).join("&");
        const href = params ? `${baseUrl}?${params}` : baseUrl;
        const isActive = t.key === active;
        return (
          <Link
            key={t.key}
            href={href}
            aria-current={isActive ? "page" : undefined}
            className={
              isActive
                ? "rounded-lg bg-brand-600 px-4 py-1.5 text-sm font-semibold text-white"
                : "rounded-lg px-4 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            }
          >
            {t.label}
          </Link>
        );
      })}
    </div>
  );
}
