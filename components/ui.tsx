import type { ComponentProps, ReactNode } from "react";

export const LINK = "break-words text-link underline underline-offset-2 hover:text-link-hover";
export const TABLE_ROW = "border-b border-line-subtle align-top last:border-b-0";
export const TABLE_CELL = "py-150 pr-150 text-body-md text-ink last:pr-0";

export function PageSection({ width = "wide", children }: { width?: "wide" | "narrow"; children: ReactNode }) {
  const maxWidth = width === "narrow" ? "max-w-narrow" : "max-w-wide";
  return <div className={`w-full ${maxWidth}`}>{children}</div>;
}

export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 className="mb-300 text-heading-lg font-bold text-ink">{children}</h1>;
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="mb-200 break-words text-heading-md font-semibold text-ink">{children}</h2>;
}

/** The heading of one section of a page, which links can name, with the actions that belong to it. */
export function SectionHeader({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return (
    <div className="mb-200 flex flex-wrap items-center justify-between gap-x-200 gap-y-100">
      <h2 id={id} className="scroll-mt-800 break-words text-heading-md font-semibold text-ink">{title}</h2>
      {children && <div className="flex flex-wrap gap-100">{children}</div>}
    </div>
  );
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-300 rounded-lg border border-line bg-surface p-200 shadow-raised md:p-300">
      <h2 className="mb-200 text-heading-sm font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}

export function Field({ label, ...input }: { label: string } & ComponentProps<"input">) {
  return (
    <label className="block min-w-0">
      <span className="mb-050 block text-body-md font-medium text-ink">{label}</span>
      <input
        className="h-control-md w-full rounded-md border border-line-input bg-surface px-150 text-body-md text-ink disabled:bg-surface-sunken disabled:text-ink-subtle"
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
        className="h-control-md w-full rounded-md border border-line-input bg-surface px-150 text-body-md text-ink disabled:bg-surface-sunken disabled:text-ink-subtle"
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
        className="w-full rounded-md border border-line-input bg-surface px-150 py-100 font-mono text-code text-ink disabled:bg-surface-sunken disabled:text-ink-subtle"
        {...textarea}
      />
    </label>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="my-200 rounded-lg border border-line-warning bg-warning-subtle px-200 py-150 text-body-md text-ink">
      {children}
    </div>
  );
}

export function Button({
  quiet = false,
  size = "md",
  ...button
}: { quiet?: boolean; size?: "sm" | "md" } & ComponentProps<"button">) {
  const color = quiet
    ? "border border-line bg-surface-subtle text-ink hover:bg-surface-subtle-hover"
    : "border border-transparent bg-brand text-ink-on-brand hover:bg-brand-hover";
  const sizeClass = size === "sm"
    ? "min-h-control-sm px-150 py-050 text-body-md"
    : "min-h-control-md px-200 py-100 text-body-md";
  return (
    <button
      type="button"
      className={`inline-flex shrink-0 items-center justify-center rounded-md font-medium whitespace-nowrap transition-colors disabled:opacity-60 ${sizeClass} ${color}`}
      {...button}
    />
  );
}

export function ErrorText({ children }: { children: string | null }) {
  return <p role="alert" className="text-body-md font-medium text-danger empty:hidden">{children}</p>;
}

export function DataTable({
  headings,
  testId,
  children,
}: {
  headings: readonly string[];
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left" data-testid={testId}>
        <thead>
          <tr className="border-b border-line">
            {headings.map((heading) => (
              <th key={heading} scope="col" className="py-100 pr-150 align-bottom text-heading-xs font-semibold text-ink-subtle last:pr-0">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
