import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Identifies this installation to vendors that ask for it. It is a random
 * value, no credential, and kept in a file of its own instead of the database,
 * so that a backup restored on another machine does not carry it there.
 */
export function hostId(dataDir: string): string {
  const path = join(dataDir, "host-id");
  try {
    writeFileSync(path, `urn:uuid:${randomUUID()}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = readFileSync(path, "utf8").trim();
  if (!/^urn:uuid:[0-9a-f-]{36}$/.test(id)) throw new Error(`The file ${path} is damaged. Delete it to get a new ID.`);
  return id;
}
