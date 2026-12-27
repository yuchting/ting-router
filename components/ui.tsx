import type { ComponentProps, ReactNode } from "react";

export const LINK = "break-words text-link underline decoration-link/40 underline-offset-2 transition-colors hover:text-link-hover hover:decoration-link-hover";
export const TABLE_ROW = "border-b border-line-subtle align-top transition-colors last:border-b-0 hover:bg-surface-sunken";
export const TABLE_CELL = "px-200 py-150 text-body-md text-ink";
export const TABLE_CELL_COMPACT = "px-100 py-150 text-body-md text-ink";

export function PageSection({ width = "wide", children }: { width?: "wide" | "narrow"; children: ReactNode }) {
  const maxWidth = width === "narrow" ? "max-w-narrow" : "max-w-wide";
  return <div className={`w-full ${maxWidth}`}>{children}</div>;
}

export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 className="mb-300 text-heading-lg font-bold tracking-tight text-ink">{children}</h1>;
}

export function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="mb-300 flex flex-wrap items-start justify-between gap-x-200 gap-y-150 border-b border-line pb-200">
      <div className="min-w-0">
        <h1 className="text-heading-lg font-bold tracking-tight text-ink">{title}</h1>
        {description && <p className="mt-050 text-body-md text-ink-subtle">{description}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-100">{children}</div>}
    </div>
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="mb-200 break-words text-heading-md font-semibold tracking-tight text-ink">{children}</h2>;
}

/** The heading of one section of a page, which links can name, with the actions that belong to it. */
export function SectionHeader({ id, title, description, children }: { id: string; title: string; description?: string; children?: ReactNode }) {
  return (
    <div className="mb-200 flex flex-wrap items-center justify-between gap-x-200 gap-y-100">
      <div className="min-w-0">
        <h2 id={id} className="scroll-mt-800 break-words text-heading-md font-semibold tracking-tight text-ink">{title}</h2>
        {description && <p className="mt-050 text-body-sm text-ink-subtle">{description}</p>}
      </div>
      {children && <div className="flex flex-wrap gap-100">{children}</div>}
    </div>
  );
}

export function Card({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mb-300 rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
      <div className="mb-200 flex flex-wrap items-start justify-between gap-x-200 gap-y-100">
        <div className="min-w-0">
          <h2 className="text-heading-sm font-semibold text-ink">{title}</h2>
          {description && <p className="mt-050 text-body-sm text-ink-subtle">{description}</p>}
        </div>
        {action && <div className="flex min-w-0 max-w-full flex-wrap gap-100">{action}</div>}
      </div>
      {children}
    </section>
  );
}

export function Badge({
  tone = "neutral",
  dot = true,
  children,
}: {
  tone?: "success" | "neutral" | "warning" | "danger";
  dot?: boolean;
  children: ReactNode;
}) {
  const toneClass = tone === "success"
    ? "border-success-line bg-success-subtle text-success-ink"
    : tone === "warning"
      ? "border-line-warning bg-warning-subtle text-warning-ink"
      : tone === "danger"
        ? "border-danger-line bg-danger-subtle text-danger"
        : "border-line bg-surface-subtle text-ink-subtle";
  const dotClass = tone === "success"
    ? "bg-success-ink"
    : tone === "warning"
      ? "bg-warning-ink"
      : tone === "danger"
        ? "bg-danger"
        : "bg-ink-subtle";
  return (
    <span className={`inline-flex items-center gap-075 rounded-full border px-100 py-025 text-body-sm font-medium whitespace-nowrap ${toneClass}`}>
      {dot && <span aria-hidden="true" className={`size-075 shrink-0 rounded-full ${dotClass}`} />}
      {children}
    </span>
  );
}

export function SegmentedNav({
  label,
  items,
}: {
  label: string;
  items: readonly { label: string; href: string; active: boolean }[];
}) {
  return (
    <nav aria-label={label}>
      <ul className="inline-flex flex-wrap items-center gap-050 rounded-md border border-line bg-surface-sunken p-050">
        {items.map((item) => (
          <li key={item.label}>
            <a
              href={item.href}
              aria-current={item.active ? "true" : undefined}
              className="inline-flex min-h-control-sm items-center rounded-sm px-150 text-body-md font-medium whitespace-nowrap text-ink-subtle transition-colors hover:text-ink aria-[current=true]:bg-surface aria-[current=true]:text-ink aria-[current=true]:shadow-raised"
            >
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode | undefined;
  title: string;
  description?: string | undefined;
  action?: ReactNode | undefined;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-line bg-surface-sunken px-300 py-500 text-center">
      {icon && <div className="mb-150 flex size-500 items-center justify-center rounded-full border border-line bg-surface text-ink-subtle">{icon}</div>}
      <p className="text-body-md font-medium text-ink">{title}</p>
      {description && <p className="mt-050 max-w-form-sm text-body-sm text-ink-subtle">{description}</p>}
      {action && <div className="mt-200">{action}</div>}
    </div>
  );
}

export function Field({ label, ...input }: { label: string } & ComponentProps<"input">) {
  return (
    <label className="block min-w-0">
      <span className="mb-050 block text-body-md font-medium text-ink">{label}</span>
      <input
        className="h-control-md w-full rounded-md border border-line-input bg-surface px-150 text-body-md text-ink transition-colors placeholder:text-ink-subtle disabled:bg-surface-sunken disabled:text-ink-subtle"
        {...input}
      />
    </label>
  );
}

export function Select({ label, ...select }: { label: string } & ComponentProps<"select">) {
  return (
    <label className="block min-w-0">
      <span className="mb-050 block text-body-md font-medium text-ink">{label}</span>
      <select
        className="h-control-md w-full rounded-md border border-line-input bg-surface px-150 text-body-md text-ink transition-colors disabled:bg-surface-sunken disabled:text-ink-subtle"
        {...select}
      />
    </label>
  );
}

export function TextArea({ label, ...textarea }: { label: string } & ComponentProps<"textarea">) {
  return (
    <label className="block min-w-0">
      <span className="mb-050 block text-body-md font-medium text-ink">{label}</span>
      <textarea
        className="w-full rounded-md border border-line-input bg-surface px-150 py-100 font-mono text-code text-ink transition-colors disabled:bg-surface-sunken disabled:text-ink-subtle"
        {...textarea}
      />
    </label>
  );
}

export function Notice({ tone = "warning", children }: { tone?: "warning" | "info" | "success"; children: ReactNode }) {
  const toneClass = tone === "success"
    ? "border-success-line bg-success-subtle text-ink"
    : tone === "info"
      ? "border-line bg-surface-sunken text-ink"
      : "border-line-warning bg-warning-subtle text-ink";
  return (
    <div role="status" className={`my-200 rounded-lg border px-200 py-150 text-body-md ${toneClass}`}>
      {children}
    </div>
  );
}

export function Button({
  quiet = false,
  variant,
  size = "md",
  ...button
}: { quiet?: boolean; variant?: "primary" | "secondary" | "danger" | "console"; size?: "sm" | "md" } & ComponentProps<"button">) {
  const resolved = variant ?? (quiet ? "secondary" : "primary");
  const color = resolved === "secondary"
    ? "border border-line bg-surface text-ink hover:bg-surface-subtle"
    : resolved === "danger"
      ? "border border-danger-line bg-danger-subtle text-danger hover:bg-danger-line"
      : resolved === "console"
        ? "border border-console-line bg-console-surface text-ink-inverse hover:bg-console-hover"
        : "border border-transparent bg-brand text-ink-on-brand hover:bg-brand-hover";
  const sizeClass = size === "sm"
    ? "min-h-control-sm px-150 py-050 text-body-md"
    : "min-h-control-md px-200 py-100 text-body-md";
  return (
    <button
      type="button"
      className={`inline-flex shrink-0 items-center justify-center gap-075 rounded-md font-medium whitespace-nowrap transition-colors disabled:opacity-50 ${sizeClass} ${color}`}
      {...button}
    />
  );
}

export function ErrorText({ children }: { children: string | null }) {
  return <p role="alert" className="text-body-md font-medium text-danger empty:hidden">{children}</p>;
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange(next: boolean): void;
  label?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel ?? label ?? "Toggle"}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`inline-flex h-300 w-500 shrink-0 items-center rounded-full border p-025 transition-colors disabled:opacity-50 ${
        checked ? "justify-end border-transparent bg-brand" : "justify-start border-line-input bg-surface-subtle"
      }`}
    >
      <span
        aria-hidden="true"
        className={`size-200 rounded-full transition-colors ${checked ? "bg-ink-on-brand" : "bg-ink-subtle"}`}
      />
    </button>
  );
  if (!label) return control;
  return (
    <span className="inline-flex items-center gap-100 text-body-sm font-medium text-ink-subtle">
      <span>{label}</span>
      {control}
    </span>
  );
}

export function DataTable({
  headings,
  testId,
  dense = false,
  children,
}: {
  headings: readonly string[];
  testId?: string;
  dense?: boolean;
  children: ReactNode;
}) {
  const headCell = dense ? "px-100 py-100" : "px-200 py-100";
  return (
    <div className="overflow-x-auto rounded-md border border-line">
      <table className="w-full border-collapse text-left" data-testid={testId}>
        <thead className="bg-surface-sunken">
          <tr className="border-b border-line">
            {headings.map((heading) => (
              <th key={heading} scope="col" className={`${headCell} align-bottom text-heading-xs font-semibold text-ink-subtle`}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="bg-surface">{children}</tbody>
      </table>
    </div>
  );
}
