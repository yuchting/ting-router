import type { PublicUrlState } from "./api-types.ts";

export interface PageInfo {
  path: string;
  label: string;
}

// Every page is a single segment below the mount root. Document-relative
// asset and link URLs depend on this; use query parameters for detail views.
export const PAGES: readonly PageInfo[] = [
  { path: "/", label: "Overview" },
  { path: "/endpoint", label: "Endpoint" },
  { path: "/keys", label: "API keys" },
  { path: "/providers", label: "Providers" },
  { path: "/accounts", label: "Accounts" },
  { path: "/quota", label: "Quota tracker" },
  { path: "/models", label: "Models" },
  { path: "/combos", label: "Combos" },
  { path: "/modifiers", label: "Context modifiers" },
  { path: "/usage", label: "Usage" },
  { path: "/pricing", label: "System pricing" },
  { path: "/logs", label: "Console log" },
  { path: "/settings", label: "Settings" },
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
