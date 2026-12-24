import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempDir(): { path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), "ting-router-test-"));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}
