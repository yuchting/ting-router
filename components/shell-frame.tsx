"use client";

import {
  BarChart3,
  CircleDollarSign,
  Gauge,
  GitBranch,
  LayoutDashboard,
  Menu,
  Server,
  Settings,
  SlidersHorizontal,
  Terminal,
  Webhook,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { PAGES, relativeHref, type PageInfo } from "../shared/pages.ts";
import { SignOutButton } from "./sign-out-button.tsx";
import { ThemeToggle } from "./theme-toggle.tsx";

const PAGE_ICONS: Readonly<Record<string, LucideIcon>> = {
  "/management": LayoutDashboard,
  "/endpoint": Webhook,
  "/providers": Server,
  "/quota": Gauge,
  "/combos": GitBranch,
  "/modifiers": SlidersHorizontal,
  "/usage": BarChart3,
  "/pricing": CircleDollarSign,
  "/logs": Terminal,
  "/settings": Settings,
};

const NAV_GROUPS: readonly { label: string; paths: readonly string[] }[] = [
  { label: "General", paths: ["/management", "/endpoint"] },
  { label: "Access", paths: ["/providers", "/quota"] },
  { label: "Routing", paths: ["/combos", "/modifiers"] },
  { label: "Observability", paths: ["/usage", "/pricing", "/logs", "/settings"] },
];

export function BrandMark() {
  return (
    <span className="inline-flex size-300 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-nav-accent">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-200">
        <circle cx="12" cy="5" r="2.2" />
        <circle cx="6" cy="18.5" r="2.2" />
        <circle cx="18" cy="18.5" r="2.2" />
        <path d="M10.7 7 7.3 16.5M13.3 7l3.4 9.5M8.2 18.5h7.6" />
      </svg>
    </span>
  );
}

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

  const byPath = new Map<string, PageInfo>(PAGES.map((page) => [page.path, page]));

  const asideClass = open
    ? "fixed inset-y-0 left-0 z-modal flex h-screen w-sidebar shrink-0 flex-col border-r border-line bg-nav p-200 text-nav-ink shadow-overlay md:sticky md:top-0 md:z-auto md:shadow-none"
    : "hidden border-r border-line bg-nav p-200 text-nav-ink md:sticky md:top-0 md:flex md:h-screen md:w-sidebar md:shrink-0 md:flex-col";

  return (
    <div className="min-h-screen bg-canvas md:flex">
      <header className="sticky top-0 z-nav flex h-topbar items-center justify-between border-b border-line bg-nav px-200 text-nav-ink-active md:hidden">
        <span className="inline-flex items-center gap-100 text-heading-sm font-semibold text-nav-ink-active">
          <BrandMark />
          ting-router
        </span>
        <button
          type="button"
          aria-expanded={open}
          aria-controls="shell-sidebar"
          aria-label="Open navigation menu"
          onClick={() => setOpen((current) => !current)}
          className="inline-flex min-h-control-md items-center gap-075 rounded-md border border-line bg-surface px-150 text-body-md font-medium text-ink hover:bg-surface-subtle"
        >
          <Menu aria-hidden="true" className="size-200 shrink-0" />
          <span>Menu</span>
        </button>
      </header>
      {open && (
        <div
          aria-hidden="true"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-blanket bg-backdrop md:hidden"
        />
      )}
      <aside id="shell-sidebar" aria-label="Sidebar navigation" className={asideClass}>
        <div className="flex items-center justify-between gap-100 px-050">
          <p className="inline-flex items-center gap-100 text-heading-sm font-semibold tracking-tight text-nav-ink-active">
            <BrandMark />
            <span>ting-router</span>
          </p>
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setOpen(false)}
            className="inline-flex size-400 items-center justify-center rounded-md border border-line bg-surface text-ink-subtle hover:bg-surface-subtle hover:text-ink md:hidden"
          >
            <X aria-hidden="true" className="size-200 shrink-0" />
          </button>
        </div>
        <nav aria-label="Main" className="mt-300 flex-1 space-y-250 overflow-y-auto">
          {NAV_GROUPS.map((group) => {
            const items = group.paths.map((itemPath) => byPath.get(itemPath)).filter((item): item is PageInfo => item !== undefined);
            if (items.length === 0) return null;
            return (
              <div key={group.label}>
                <p className="mb-075 px-150 text-body-sm font-semibold tracking-wider text-ink-subtle uppercase">{group.label}</p>
                <ul className="space-y-025">
                  {items.map((page) => {
                    const Icon = PAGE_ICONS[page.path] ?? LayoutDashboard;
                    const active = page.path === path;
                    return (
                      <li key={page.path}>
                        {/* Plain links on purpose: full navigations need no router knowledge of the mount. */}
                        <a
                          href={relativeHref(page.path)}
                          aria-current={active ? "page" : undefined}
                          onClick={() => setOpen(false)}
                          className="flex min-h-control-md items-center gap-100 rounded-md px-150 py-100 text-body-md text-nav-ink transition-colors hover:bg-nav-hover hover:text-nav-ink-active aria-[current=page]:bg-nav-active aria-[current=page]:font-medium aria-[current=page]:text-nav-ink-active"
                        >
                          <Icon aria-hidden="true" className={`size-200 shrink-0 ${active ? "text-nav-accent" : ""}`} />
                          <span>{page.label}</span>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </nav>
        <div className="mt-200 space-y-150 border-t border-line pt-150">
          <ThemeToggle />
          <SignOutButton />
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-200 py-300 md:px-400 md:py-400">
        <div className="mx-auto w-full max-w-wide">{children}</div>
      </main>
    </div>
  );
}
