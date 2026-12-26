import type { ReactNode } from "react";
import { ShellFrame } from "../../components/shell-frame.tsx";
import { pageContext } from "../page-context.ts";

export default async function ShellLayout({ children }: { children: ReactNode }) {
  const { path } = await pageContext();
  return <ShellFrame path={path}>{children}</ShellFrame>;
}
