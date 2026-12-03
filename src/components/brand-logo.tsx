/** Leo mark + wordmark, in the same layout as the AMFinX tool. */
export function BrandMark({ className = "h-9 w-9" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center rounded-xl bg-gradient-to-br from-brand-500 to-brand-700 font-bold text-white shadow-sm ${className}`}
    >
      <span className="text-[1.15rem] leading-none">L</span>
    </span>
  );
}

export function BrandWordmark({ className = "text-[17px]" }: { className?: string }) {
  return (
    <span aria-label="Leo" className={`font-brand leading-none text-brand-900 ${className}`}>
      <span aria-hidden="true" className="font-bold">
        Leo
      </span>
    </span>
  );
}
