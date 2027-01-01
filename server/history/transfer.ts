import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { inPrivateDirectory, publish } from "../backup.ts";
import { assertIntegrity, assertSupported, transaction } from "../database.ts";
import { MAX_TOKENS } from "../inference/usage.ts";
import { HISTORY_LIMITS, TOKEN_CLASSES } from "../../shared/usage-types.ts";
import { HISTORY, isFull, limitFile, openHistory } from "./format.ts";
import { COLUMNS } from "./store.ts";

/** Requests merged in one transaction. A running server can write between two of them. */
const BATCH = 1_000;

/**
 * Writes a copy of the usage records of a live history file. Detail logs and
 * the console log are left out: they are private, and of little use later.
 */
export async function backupUsage(historyPath: string, destination: string): Promise<void> {
  if (!existsSync(historyPath)) throw new Error("There is no history file yet.");
  await inPrivateDirectory(dirname(destination), async (path) => {
    copyUsage(historyPath, path);
    publish(path, destination);
  });
}

/**
 * Adds the usage records of a backup to the history file. Nothing that exists
 * is changed or deleted, and what is there already is skipped, so it can be
 * repeated after an interruption. Settings and logs are not touched. The file
 * gets no larger than the server would let it become.
 */
export async function restoreUsage(source: string, historyPath: string, fileBytes: number = HISTORY_LIMITS.fileBytes): Promise<{ added: number; skipped: number }> {
  if (!existsSync(source)) throw new Error("The backup does not exist.");
  const directory = dirname(historyPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return inPrivateDirectory(directory, async (path) => {
    copyUsage(source, path);
    const live = openHistory(historyPath);
    try {
      limitFile(live, fileBytes);
      live.prepare("ATTACH DATABASE ? AS backup").run(path);
      return merge(live);
    } finally {
      live.close();
    }
  });
}

/**
 * Copies the usage records, and nothing else, into a new file. Details, log
 * entries and settings are never read, so they cannot be left behind in a file
 * that an interrupted command did not remove. All rows are read in one
 * transaction and belong to one state of the source, which is not changed.
 */
export function copyUsage(source: string, path: string): void {
  assertSource(source);
  const db = openHistory(path);
  try {
    // One file without sidecars, as it is published under another name.
    db.exec("PRAGMA journal_mode = DELETE");
    db.prepare("ATTACH DATABASE ? AS source").run(`${pathToFileURL(source).href}?mode=ro`);
    transaction(db, () => {
      const requests = commonColumns(db, "requests").filter((name) => name !== "detail").join(", ");
      const attempts = commonColumns(db, "attempts").join(", ");
      db.exec(`INSERT INTO main.requests (${requests}, detail) SELECT ${requests}, 'none' FROM source.requests ORDER BY id`);
      db.exec(`INSERT INTO main.attempts (${attempts}) SELECT ${attempts} FROM source.attempts ORDER BY request_id, position`);
    });
    db.exec("DETACH DATABASE source");
    assertIntegrity(db);
  } catch (error) {
    // The constraints of the new file are checked with every row. A connection that only reads does not check those of the source.
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === 19) throw new Error("The usage records failed their integrity check.", { cause: error });
    throw error;
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
}

/** Checks the structure, and the two tables that are read, before anything is taken from them. */
function assertSource(source: string): void {
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  try {
    assertSupported(HISTORY, db);
    for (const table of ["requests", "attempts"]) {
      if (db.prepare(`PRAGMA integrity_check(${table})`).get()?.integrity_check !== "ok") throw new Error("The usage records failed their integrity check.");
    }
    const tooLarge = TOKEN_CLASSES.map((name) => `${COLUMNS[name]} > ${MAX_TOKENS}`).join(" OR ");
    if (db.prepare(`SELECT 1 FROM attempts WHERE ${tooLarge} LIMIT 1`).get()) throw new Error("The usage records contain counts that this server never records.");
  } finally {
    db.close();
  }
}

function columnsOf(db: DatabaseSync, table: string, schema = "main"): string[] {
  return db.prepare(`SELECT name FROM pragma_table_info('${table}', '${schema}')`).all().map(({ name }) => String(name));
}

function commonColumns(db: DatabaseSync, table: string): string[] {
  const source = new Set(columnsOf(db, table, "source"));
  return columnsOf(db, table, "main").filter((name) => source.has(name));
}

function merge(db: DatabaseSync): { added: number; skipped: number } {
  const request = columnsOf(db, "requests").filter((name) => name !== "id").join(", ");
  const attempt = columnsOf(db, "attempts").filter((name) => name !== "request_id");
  // Rows get new IDs here. The trace ID says which request is meant.
  const addAttempts = db.prepare(`INSERT INTO main.attempts (request_id, ${attempt.join(", ")}) SELECT ?, ${attempt.join(", ")} FROM backup.attempts WHERE request_id = ?`);
  const addRequest = db.prepare(`INSERT OR IGNORE INTO main.requests (${request}) SELECT ${request} FROM backup.requests WHERE id = ?`);
  const next = db.prepare("SELECT id FROM backup.requests WHERE id > ? ORDER BY id LIMIT ?");
  const result = { added: 0, skipped: 0 };
  for (let last = 0; ; ) {
    const ids = next.all(last, BATCH).map(({ id }) => Number(id));
    if (ids.length === 0) return result;
    let added = 0;
    try {
      transaction(db, () => {
        for (const id of ids) {
          const { changes, lastInsertRowid } = addRequest.run(id);
          if (changes === 0) continue;
          addAttempts.run(lastInsertRowid, id);
          added += 1;
        }
      });
    } catch (error) {
      if (!isFull(error)) throw error;
      throw new Error(`The restore is incomplete: the history file has reached its limit, or the disk is full. ${result.added} requests were added before. They stay, and the command can be repeated once there is room.`, { cause: error });
    }
    // Only what was committed counts.
    result.added += added;
    result.skipped += ids.length - added;
    last = ids.at(-1)!;
  }
}
