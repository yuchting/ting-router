"use client";

import { useEffect, useState, type ReactNode } from "react";
import { PAGES, relativeHref } from "../shared/pages.ts";
import { SignOutButton } from "./sign-out-button.tsx";

export function ShellFrame({ path, children }: { path: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const asideClass = open
    ? "fixed inset-y-0 left-0 z-modal flex h-screen w-sidebar shrink-0 flex-col bg-nav p-200 text-ink-inverse shadow-overlay md:sticky md:top-0 md:z-auto md:shadow-none"
    : "hidden bg-nav p-200 text-ink-inverse md:sticky md:top-0 md:flex md:h-screen md:w-sidebar md:shrink-0 md:flex-col";

  return (
    <div className="min-h-screen md:flex">
      <header className="sticky top-0 z-nav flex h-topbar items-center justify-between bg-nav px-200 text-ink-inverse md:hidden">
        <span className="text-heading-sm font-semibold text-ink-inverse">ting-router</span>
        <button
          type="button"
          aria-expanded={open}
          aria-controls="shell-sidebar"
          aria-label="Open navigation menu"
          onClick={() => setOpen((current) => !current)}
          className="inline-flex min-h-control-md items-center rounded-md border border-nav-hover px-150 text-body-md font-medium text-ink-inverse hover:bg-nav-hover"
        >
          Menu
        </button>
      </header>
      {open && (
        <div
          aria-hidden="true"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-blanket bg-nav/50 md:hidden"
        />
      )}
      <aside id="shell-sidebar" aria-label="Sidebar navigation" className={asideClass}>
        <div className="flex items-center justify-between gap-100">
          <p className="px-150 text-heading-sm font-semibold text-ink-inverse">ting-router</p>
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setOpen(false)}
            className="inline-flex min-h-control-sm items-center rounded-md border border-nav-hover px-100 text-body-sm font-medium text-ink-inverse hover:bg-nav-hover md:hidden"
          >
            Close
          </button>
        </div>
        <nav aria-label="Main" className="mt-200 flex-1 overflow-y-auto">
          <ul className="space-y-050">
            {PAGES.map((page) => (
              <li key={page.path}>
                {/* Plain links on purpose: full navigations need no router knowledge of the mount. */}
                <a
                  href={relativeHref(page.path)}
                  aria-current={page.path === path ? "page" : undefined}
                  onClick={() => setOpen(false)}
                  className="flex min-h-control-md items-center rounded-md px-150 py-100 text-body-md text-ink-inverse transition-colors hover:bg-nav-hover aria-[current=page]:bg-nav-active aria-[current=page]:font-semibold"
                >
                  {page.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="mt-200 border-t border-nav-hover pt-150">
          <SignOutButton />
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-200 py-300 md:px-400 md:py-400">
        <div className="mx-auto w-full max-w-wide">{children}</div>
      </main>
    </div>
  );
}
