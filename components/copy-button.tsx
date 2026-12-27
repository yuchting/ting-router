"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui.tsx";

export function CopyButton({
  value,
  label = "Copy",
  ariaLabel,
  size = "sm",
  variant = "secondary",
}: {
  value: string;
  label?: string;
  ariaLabel?: string;
  size?: "sm" | "md";
  variant?: "secondary" | "console";
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
      setCopied(true);
    }
  };

  return (
    <Button variant={variant} size={size} aria-label={ariaLabel ?? `${label} value`} onClick={() => void copy()}>
      {copied ? <Check aria-hidden="true" className={`size-150 shrink-0 ${variant === "console" ? "text-info-inverse" : "text-success-ink"}`} /> : <Copy aria-hidden="true" className="size-150 shrink-0" />}
      <span>{copied ? "Copied" : label}</span>
    </Button>
  );
}
