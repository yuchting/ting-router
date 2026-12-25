import type { NextConfig } from "next";

// No basePath here on purpose: the mount path is runtime state
// owned by server/http-boundary.ts, so one build serves every prefix.
const config: NextConfig = {
  // sop.sh builds releases below the checkout, in data/releases. Without this, Next.js would take
  // the lock file of the checkout for the root and let its files into the build.
  turbopack: { root: import.meta.dirname },
  // Document-relative assets: every page lives exactly one level below the
  // slash-terminated mount root, so "./_next/..." resolves under any mount.
  assetPrefix: ".",
  poweredByHeader: false,
  reactStrictMode: true,
};

export default config;
