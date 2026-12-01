import type { ReactNode } from "react";

/** Một ô số liệu của My Wealth (bản phác wealth-v2 màn 12): `hero` = ô nền tối đầu hàng. */
export function WealthTile({
  label,
  value,
  hint,
  hero = false,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  hero?: boolean;
}) {
  return (
    <section
      aria-label={label}
      className={`flex min-w-0 flex-col gap-1 rounded-tile border p-4 ${hero ? "border-ink bg-ink text-surface" : "border-border bg-surface"}`}
    >
      <span
        className={`text-xs font-extrabold tracking-[0.04em] uppercase ${hero ? "text-surface/75" : "text-muted"}`}
      >
        {label}
      </span>
      <strong className="text-[26px] leading-tight font-extrabold tabular-nums">{value}</strong>
      {hint === undefined || hint === null ? null : (
        <span className={`text-xs ${hero ? "text-surface/75" : "text-ink-2"}`}>{hint}</span>
      )}
    </section>
  );
}
