import type { PublicUrlState } from "./api-types.ts";

export interface PageInfo {
  path: string;
  label: string;
  built: boolean;
}

// Every page is a single segment below the mount root. Document-relative
// asset and link URLs depend on this; use query parameters for detail views.
export const PAGES: readonly PageInfo[] = [
  { path: "/", label: "Overview", built: true },
  { path: "/endpoint", label: "Endpoint", built: true },
  { path: "/keys", label: "API keys", built: true },
  { path: "/providers", label: "Providers", built: true },
  { path: "/models", label: "Models", built: true },
  { path: "/combos", label: "Combos", built: true },
  { path: "/modifiers", label: "Context modifiers", built: true },
  { path: "/usage", label: "Usage", built: false },
  { path: "/logs", label: "Logs", built: false },
  { path: "/settings", label: "Settings", built: true },
];

export const LOGIN_PATH = "/login";

/** Internal header carrying PageContext from the Node boundary to Next. */
export const CONTEXT_HEADER = "x-ting-context";

export interface PageContext {
  path: string;
  /** False when the connection may expose credentials. */
  signInAllowed: boolean;
  initialized: boolean;
  publicUrl: PublicUrlState;
}

/** Link relative to the current page, valid under every mount. */
export function relativeHref(path: string): string {
  return path === "/" ? "./" : `.${path}`;
}
