import type { NextConfig } from "next";

// No basePath here on purpose: the mount path is runtime state
// owned by server/http-boundary.ts, so one build serves every prefix.
const config: NextConfig = {
  // Document-relative assets: every page lives exactly one level below the
  // slash-terminated mount root, so "./_next/..." resolves under any mount.
  assetPrefix: ".",
  poweredByHeader: false,
  reactStrictMode: true,
};

export default config;
