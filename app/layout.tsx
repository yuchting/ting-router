import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = { title: "ting-router" };
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* Stops browsers from requesting /favicon.ico outside the mount. */}
        <link rel="icon" href="data:," />
      </head>
      <body className="bg-slate-100 text-slate-900">{children}</body>
    </html>
  );
}
