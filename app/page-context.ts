import { headers } from "next/headers";
import { CONTEXT_HEADER, type PageContext } from "../shared/pages.ts";

export async function pageContext(): Promise<PageContext> {
  const value = (await headers()).get(CONTEXT_HEADER);
  if (!value) throw new Error("Pages are served only through server/main.ts.");
  return JSON.parse(value) as PageContext;
}
