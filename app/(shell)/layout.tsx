import type { ReactNode } from "react";
import { SignOutButton } from "../../components/sign-out-button.tsx";
import { PAGES, relativeHref } from "../../shared/pages.ts";
import { pageContext } from "../page-context.ts";

export default async function ShellLayout({ children }: { children: ReactNode }) {
  const { path } = await pageContext();
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col bg-slate-900 p-4 text-slate-100">
        <p className="mb-6 px-3 text-lg font-semibold">ting-router</p>
        <nav aria-label="Main" className="flex-1 overflow-y-auto">
          <ul className="space-y-1">
            {PAGES.map((page) => (
              <li key={page.path} className="flex items-center justify-between gap-2">
                {/* Plain links on purpose: full navigations need no router knowledge of the mount. */}
                <a
                  href={relativeHref(page.path)}
                  aria-current={page.path === path ? "page" : undefined}
                  className="flex-1 rounded px-3 py-2 hover:bg-slate-700 aria-[current=page]:bg-teal-700"
                >
                  {page.label}
                </a>
                {!page.built && <span className="text-xs text-slate-300">Planned</span>}
              </li>
            ))}
          </ul>
        </nav>
        <SignOutButton />
      </aside>
      <main className="min-w-0 flex-1 p-8">{children}</main>
    </div>
  );
}
