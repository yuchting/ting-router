import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig, type Config } from "../../server/config.ts";

/** The settings of a server whose files are all in this directory. */
export const configIn = (path: string, context: Partial<Config["context"]> = {}): Config => {
  const config = loadConfig({ TING_DATA_DIR: path });
  return { ...config, context: { ...config.context, path: join(path, "context.db"), ...context } };
};

export const totalOf = (db: DatabaseSync) => Number(db.prepare("SELECT total_bytes FROM context_meta").get()?.total_bytes);
