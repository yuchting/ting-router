import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = { title: "ting-router" };
export const dynamic = "force-dynamic";

/** Reads the user's explicit theme preference before paint without ever writing storage or cookies. */
const THEME_INIT_SCRIPT =
  'try{var t=localStorage.getItem("ting-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t;}catch{}';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const csp = (await headers()).get("content-security-policy") ?? "";
  const nonce = /nonce-([^';\s]+)/.exec(csp)?.[1];
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Stops browsers from requesting /favicon.ico outside the mount. */}
        <link rel="icon" href="data:," />
        {nonce && <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />}
      </head>
      <body className="bg-canvas text-body-md text-ink antialiased">{children}</body>
    </html>
  );
}
