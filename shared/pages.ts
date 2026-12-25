import type { PublicUrlState } from "./api-types.ts";

export interface PageInfo {
  path: string;
  label: string;
}

/** The first page of the console. The mount root itself only leads here or to the login page. */
export const HOME_PATH = "/management";

// Every page is a single segment below the mount root. Document-relative
// asset and link URLs depend on this; use query parameters for detail views.
export const PAGES: readonly PageInfo[] = [
  { path: HOME_PATH, label: "Overview" },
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

/** For the help of the login pages, from the top of the checkout. */
export const RESET_COMMAND = "./sop.sh reset-admin-password --confirm";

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
  return `.${path}`;
}
