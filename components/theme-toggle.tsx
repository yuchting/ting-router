"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";

type ThemeMode = "system" | "light" | "dark";

const STORAGE_KEY = "ting-theme";

const OPTIONS: readonly { mode: ThemeMode; label: string; Icon: typeof Monitor }[] = [
  { mode: "system", label: "System", Icon: Monitor },
  { mode: "light", label: "Light", Icon: Sun },
  { mode: "dark", label: "Dark", Icon: Moon },
];

function applyTheme(mode: ThemeMode): void {
  if (mode === "system") {
    delete document.documentElement.dataset.theme;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage may be disabled; keep DOM state updated.
    }
  } else {
    document.documentElement.dataset.theme = mode;
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // Storage may be disabled; keep DOM state updated.
    }
  }
}

export function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>("system");

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "light" || saved === "dark") setMode(saved);
    } catch {
      // Ignore unavailable storage.
    }
  }, []);

  return (
    <div role="group" aria-label="Theme" className="grid grid-cols-3 gap-050 rounded-md border border-line bg-surface-subtle p-050">
      {OPTIONS.map(({ mode: option, label, Icon }) => {
        const active = mode === option;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            aria-label={`${label} theme`}
            onClick={() => {
              setMode(option);
              applyTheme(option);
            }}
            className={`inline-flex min-h-control-sm items-center justify-center gap-050 rounded-sm px-075 text-body-sm font-medium transition-colors ${
              active
                ? "bg-surface text-ink shadow-raised"
                : "text-ink-subtle hover:text-ink"
            }`}
          >
            <Icon aria-hidden="true" className="size-150 shrink-0" />
            <span className="sr-only">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
