import type { ReactNode } from "react";

/** Drawn for this console, so that nothing is loaded from elsewhere. They are no logos of the vendors. */
const SHAPES: Readonly<Record<string, ReactNode>> = {
  chatgpt: (
    <>
      <path d="M4 5.5h16v11h-8.5L7 20.5v-4H4z" />
      <path d="M8.5 11h.01M12 11h.01M15.5 11h.01" />
    </>
  ),
  codex: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" />
    </>
  ),
  "github-copilot": (
    <>
      <path d="M5 11.5C5 7 7.5 4.5 12 4.5s7 2.5 7 7M3.5 12.5v3.5c2 2.5 5 3.5 8.5 3.5s6.5-1 8.5-3.5v-3.5" />
      <rect x="6" y="9" width="5" height="4.5" rx="1.5" />
      <rect x="13" y="9" width="5" height="4.5" rx="1.5" />
      <path d="M10 16.5h.01M14 16.5h.01" />
    </>
  ),
  claude: <path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6 6 18" />,
  "google-ai-ultra": (
    <>
      <path d="M10.5 5c.7 4.5 2 5.8 6.5 6.5-4.5.7-5.8 2-6.5 6.5-.7-4.5-2-5.8-6.5-6.5 4.5-.7 5.8-2 6.5-6.5z" />
      <path d="M18.5 3.5v4M16.5 5.5h4M18.5 16.5v4M16.5 18.5h4" />
    </>
  ),
  "google-antigravity": <path d="M12 4 5 16.5M12 4l7 12.5M8.5 14 12 10.5l3.5 3.5M5 20.5h14" />,
  "google-gemini-cli": (
    <>
      <path d="M12 4c.8 5.5 2.5 7.2 8 8-5.5.8-7.2 2.5-8 8-.8-5.5-2.5-7.2-8-8 5.5-.8 7.2-2.5 8-8z" />
    </>
  ),
  xai: <path d="m5 4.5 14 15M19 4.5l-5 5.5M10 14l-5 5.5" />,
};

/** For a vendor without a shape of its own. */
const ACCOUNT = (
  <>
    <circle cx="12" cy="8.5" r="4" />
    <path d="M4.5 20c1-4 3.7-6 7.5-6s6.5 2 7.5 6" />
  </>
);

/** Decoration only: the name of the vendor always stands next to it. */
export function VendorIcon({ vendor }: { vendor: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="size-300 shrink-0 text-brand">
      {Object.hasOwn(SHAPES, vendor) ? SHAPES[vendor] : ACCOUNT}
    </svg>
  );
}
