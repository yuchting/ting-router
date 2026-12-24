import type { ComponentProps, ReactNode } from "react";

export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 className="mb-6 text-2xl font-semibold">{children}</h1>;
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-6 max-w-4xl rounded-lg border border-slate-300 bg-white p-6">
      <h2 className="mb-4 text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Field({ label, ...input }: { label: string } & ComponentProps<"input">) {
  return (
    <label className="block">
      <span className="mb-1 block font-medium">{label}</span>
      <input className="w-full rounded border border-slate-500 px-3 py-2" {...input} />
    </label>
  );
}

export function Select({ label, ...select }: { label: string } & ComponentProps<"select">) {
  return (
    <label className="block">
      <span className="mb-1 block font-medium">{label}</span>
      <select className="w-full rounded border border-slate-500 bg-white px-3 py-2" {...select} />
    </label>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return <div role="status" className="my-4 max-w-4xl rounded bg-amber-100 p-3">{children}</div>;
}

export function Button({ quiet = false, ...button }: { quiet?: boolean } & ComponentProps<"button">) {
  const color = quiet ? "bg-slate-200 text-slate-900 hover:bg-slate-300" : "bg-teal-700 text-white hover:bg-teal-800";
  return <button type="button" className={`rounded px-4 py-2 disabled:opacity-60 ${color}`} {...button} />;
}

export function ErrorText({ children }: { children: string | null }) {
  return <p role="alert" className="text-red-800 empty:hidden">{children}</p>;
}

export function DataTable({ headings, children }: { headings: readonly string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-slate-300">{headings.map((heading) => <th key={heading} scope="col" className="py-2 pr-4">{heading}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
