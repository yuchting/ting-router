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
  { path: "/providers", label: "Providers" },
  { path: "/quota", label: "Quota tracker" },
  { path: "/combos", label: "Combo Models" },
  { path: "/modifiers", label: "Context modifiers" },
  { path: "/usage", label: "Usage" },
  { path: "/pricing", label: "System pricing" },
  { path: "/logs", label: "Console log" },
  { path: "/settings", label: "Settings" },
];

/** Pages that are now a section of another one. Of these, only the list of keys has ever read its query. */
const MOVED_PAGES: Readonly<Record<string, { path: string; section: string; keepsQuery: boolean }>> = {
  "/keys": { path: "/endpoint", section: "api-keys", keepsQuery: true },
  "/accounts": { path: "/providers", section: "oauth-providers", keepsQuery: false },
  "/models": { path: "/combos", section: "public-models", keepsQuery: false },
};
export const MOVED_PATHS: readonly string[] = Object.keys(MOVED_PAGES);

/** Where an old address leads, below the mount, or null for every other path. */
export function movedPage(path: string, search: string): string | null {
  if (!Object.hasOwn(MOVED_PAGES, path)) return null;
  const { path: target, section, keepsQuery } = MOVED_PAGES[path]!;
  return `${target}${keepsQuery ? search : ""}#${section}`;
}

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
