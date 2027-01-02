import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Config } from "../../server/config.ts";
import { contextStats, ContextStore } from "../../server/context-store.ts";
import { openDatabase } from "../../server/database.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { configIn } from "../support/context.ts";
import { tempDir } from "../support/temp.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const PLAIN = "synthetic private thinking";

let dir: ReturnType<typeof tempDir>;
let config: Config;

beforeEach(() => {
  dir = tempDir();
  config = configIn(dir.path);
});
afterEach(() => dir.remove());

const at = (name: string) => join(dir.path, name);
const cli = (args: string[], env: Record<string, string> = {}) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["server/cli.ts", ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "production", TING_DATA_DIR: dir.path, ...env } });
  return { status, stdout, stderr };
};
/** One entry that has expired, and one that has not. The main database is somewhere else, so that a command that makes one is noticed. */
const fill = () => {
  const main = openDatabase(at("elsewhere/ting.db"));
  try {
    for (const [id, now] of [["old", Date.now() - 8 * DAY], ["new", Date.now()]] as const) {
      const store = new ContextStore(config, new SecretStore(main, config.keyFile), () => now);
      store.put("response_chains", { key_id: "synthetic-key-id", route_id: "r", response_id: id }, { parent_response_id: null, turn_count: 1 }, Buffer.from(PLAIN));
      store.close();
    }
  } finally {
    main.close();
  }
};
const chains = () => contextStats(config)?.rows.response_chains;
const names = () => readdirSync(dir.path).filter((name) => !/-(?:wal|shm)$/.test(name)).sort();

test("without a store, the commands say so and create nothing", () => {
  const missing = { TING_DATA_DIR: at("none") };
  for (const args of [["context-stats"], ["purge-context", "--expired"], ["purge-context", "--all", "--accept-context-loss"]]) {
    const { status, stdout, stderr } = cli(args, missing);
    assert.deepEqual([status, stderr], [0, ""], args.join(" "));
    assert.ok(stdout.includes(`There is no context store at ${at("none/context.db")}`), stdout);
  }
  assert.deepEqual(readdirSync(dir.path), []);
});

test("context-stats shows sizes and counts, and neither content nor anything about the key", () => {
  fill();
  const { status, stdout } = cli(["context-stats"], { TING_CONTEXT_MAX_MB: "64", TING_CONTEXT_TTL_DAYS: "9" });
  assert.equal(status, 0);
  assert.ok(stdout.includes(config.context.path));
  assert.match(stdout, new RegExp(`${2 * (PLAIN.length + 37)} of ${64 * 1024 * 1024} bytes`));
  assert.match(stdout, /files.*bytes.*can be larger than the limit/i);
  assert.match(stdout, /0 signatures, 2 response chains, 0 prefix snapshots, 0 prefix lineages, 0 CCR entries; 1 of them expired/);
  assert.match(stdout, /9 days/);
  assert.match(stdout, /Key file: ready/);
  const key = readFileSync(config.keyFile, "utf8").trim().split(":")[1]!;
  for (const secret of [PLAIN, key, Buffer.from(key, "base64url").toString("hex"), "synthetic-key-id"]) assert.equal(stdout.includes(secret), false);
  assert.deepEqual(names(), ["context.db", "elsewhere", "provider.key"], "no main database is made");

  rmSync(config.keyFile);
  assert.match(cli(["context-stats"]).stdout, /Key file: missing\. The entries cannot be used/);
  assert.equal(existsSync(config.keyFile), false);
});

test("purge-context takes its exact forms only, and a wrong one deletes nothing", () => {
  fill();
  const wrong = [
    [], ["--all"], ["--accept-context-loss"], ["--accept-context-loss", "--all"], ["--all", "--expired"], ["--expired", "--accept-context-loss"], ["--expired", "--all", "--accept-context-loss"],
    ["--all", "--accept-context-loss", "--expired"], ["--all", "--accept-context-loss", "more"], ["--expired", "more"], ["--expired", "--expired"], ["--ALL", "--accept-context-loss"], ["--all", "--accept-secret-loss"], ["--all", ""], [""],
  ];
  for (const args of wrong) {
    const { status, stdout, stderr } = cli(["purge-context", ...args]);
    assert.deepEqual([status, stdout], [1, ""], args.join(" "));
    assert.match(stderr, /^Usage: /);
  }
  assert.match(cli(["context-stats", "more"]).stderr, /^Usage: /);
  assert.equal(chains(), 2);
  assert.match(cli(["purge-context"]).stderr, /purge-context --expired\n[^]*purge-context --all --accept-context-loss\n/);
});

test("purge-context deletes what has expired, or everything, also without the key", () => {
  fill();
  rmSync(config.keyFile);
  const expired = cli(["purge-context", "--expired"]);
  assert.deepEqual([expired.status, chains()], [0, 1]);
  assert.match(expired.stdout, new RegExp(`1 entries with ${PLAIN.length + 37} bytes were deleted`));
  const all = cli(["purge-context", "--all", "--accept-context-loss"]);
  assert.deepEqual([all.status, chains()], [0, 0]);
  assert.match(all.stdout, /1 entries with/);
  assert.match(cli(["purge-context", "--expired"]).stdout, /0 entries with 0 bytes/);
  assert.deepEqual(names(), ["context.db", "elsewhere"], "no key and no main database is made");
});

test("the commands refuse files that are not a context store, and settings that are not valid", () => {
  openDatabase(at("ting.db")).close();
  writeFileSync(at("notes"), "synthetic notes");
  const before = ["ting.db", "notes"].map((name) => [readFileSync(at(name), "base64"), statSync(at(name)).mtimeMs]);
  for (const args of [["context-stats"], ["purge-context", "--expired"], ["purge-context", "--all", "--accept-context-loss"]]) {
    for (const [env, expected] of [
      [{ TING_CONTEXT_DB: at("ting.db") }, /TING_CONTEXT_DB.*Nothing was changed/], [{ TING_CONTEXT_DB: at("notes") }, /not a ting-router context store.*Nothing was changed/],
      [{ TING_CONTEXT_MAX_MB: "many" }, /TING_CONTEXT_MAX_MB must be/], [{ TING_CONTEXT_TTL_DAYS: "0" }, /TING_CONTEXT_TTL_DAYS must be/],
    ] as const) {
      const { status, stdout, stderr } = cli(args, env as Record<string, string>);
      assert.deepEqual([status, stdout], [1, ""], args.join(" "));
      assert.match(stderr, expected);
    }
  }
  assert.deepEqual(["ting.db", "notes"].map((name) => [readFileSync(at(name), "base64"), statSync(at(name)).mtimeMs]), before);
});

test("context-stats counts CCR entries and purge-context removes them", () => {
  const main = openDatabase(at("elsewhere/ting.db"));
  try {
    const store = new ContextStore(config, new SecretStore(main, config.keyFile), () => Date.now());
    assert.equal(store.put("ccr_entries" as Parameters<ContextStore["put"]>[0], { key_id: "synthetic-key-id", ccr_hash: "a".repeat(64) } as Parameters<ContextStore["put"]>[1], { combo_id: "c", tool_name: "read_file", original_tokens: 10, original_item_count: 1, compressed_item_count: 1 } as Parameters<ContextStore["put"]>[2], Buffer.from(PLAIN)), true);
    store.close();
  } finally {
    main.close();
  }
  const { status, stdout } = cli(["context-stats"]);
  assert.equal(status, 0);
  assert.match(stdout, /0 signatures, 0 response chains, 0 prefix snapshots, 0 prefix lineages, 1 CCR entries; 0 of them expired/);
  const all = cli(["purge-context", "--all", "--accept-context-loss"]);
  assert.equal(all.status, 0);
  assert.match(all.stdout, /1 entries with/);
});
