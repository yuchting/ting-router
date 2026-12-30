// Prompt packs in the database: the seeds, what can never change, and backups.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { backupDatabase, restoreDatabase } from "../../server/backup.ts";
import { LATEST_VERSION, openDatabase } from "../../server/database.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { createPhase1Database, SCHEMA_10, SCHEMA_2, SCHEMA_3, SCHEMA_4, SCHEMA_5, SCHEMA_6, SCHEMA_7, SCHEMA_8, SCHEMA_9 } from "../support/phase1-database.ts";
import { PACK_LIMITS } from "../../shared/prompt-pack-types.ts";
import { tempDir } from "../support/temp.ts";

const ACCEPT = { acceptCredentialRollback: true };
/** As the brief of this change has fixed them, and not read from the code that is tested. */
const SEEDS = {
  caveman: { url: "https://github.com/JuliusBrussee/caveman", ref: "fcf7663366c217dc8f334a11028de52ed950ceab", sha256: "daf9cec496ebd039809d8236f99f17fa1b4beaadf8ce4e2d532d0da51d70afce" },
  ponytail: { url: "https://github.com/DietrichGebert/ponytail", ref: "4b36f09c2754e7663f93afe1ee8b79b684e59356", sha256: "9badd22a32e19cb884e46dfa8d3aae82bb81dfa5484105b8b4f0262df823a509" },
};
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const rule = (pack: string, version?: number) => ({ type: "prompt-pack", version: 1, options: { pack, ...(version ? { version } : {}) } });

let dir: ReturnType<typeof tempDir>;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = tempDir();
  file = join(dir.path, "ting.db");
});
afterEach(() => {
  if (db?.isOpen) db.close();
  dir.remove();
});

/** The state of all pack tables, for comparisons. */
const dump = (from = db) => JSON.stringify(["prompt_packs", "prompt_pack_versions"].map((table) => from.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()));

async function createSchema10(path: string): Promise<void> {
  await createPhase1Database(path);
  const raw = new DatabaseSync(path);
  for (const sql of [SCHEMA_2, SCHEMA_3, SCHEMA_4, SCHEMA_5, SCHEMA_6, SCHEMA_7, SCHEMA_8, SCHEMA_9, SCHEMA_10]) raw.exec(sql);
  raw.exec("PRAGMA user_version = 10; INSERT INTO modifier_profiles VALUES ('aaaaaaaa-0000-4000-8000-000000000000', 'Kept', 'active', 1, 1); INSERT INTO modifier_revisions VALUES ('aaaaaaaa-0000-4000-8000-000000000000', 1, '[]', 1)");
  raw.close();
}

test("new and upgraded databases have the two approved packs, byte for byte, with their source", async () => {
  await createSchema10(join(dir.path, "old.db"));
  for (const path of [file, join(dir.path, "old.db")]) {
    db = openDatabase(path);
    const packs = new PromptPacks(db);
    assert.deepEqual(packs.list().map(({ slug, sourceKind, activeVersion }) => [slug, sourceKind, activeVersion]), [["caveman", "preset", 1], ["ponytail", "preset", 1]]);
    for (const [slug, seed] of Object.entries(SEEDS)) {
      const pack = packs.list().find((entry) => entry.slug === slug)!;
      const [version] = packs.versions(pack.id);
      assert.deepEqual([pack.sourceUrl, pack.sourcePath, version!.version, version!.upstreamRef, version!.sha256], [seed.url, `skills/${slug}/SKILL.md`, 1, seed.ref, seed.sha256]);
      const { text } = packs.snapshot(slug)!;
      assert.deepEqual([sha256(text), Buffer.byteLength(text)], [seed.sha256, version!.bytes]);
      assert.ok(readFileSync(new URL(`../../server/prompt-packs/${slug}.md`, import.meta.url)).equals(Buffer.from(text)));
      assert.match(readFileSync(new URL(`../../server/prompt-packs/${slug}.LICENSE`, import.meta.url), "utf8"), /^MIT License\n\nCopyright \(c\) 2026 /);
    }
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, LATEST_VERSION);
    const before = dump();
    db.close();
    db = openDatabase(path);
    assert.equal(dump(), before, "a second start changes nothing");
    assert.equal(new Modifiers(db).list().length, path === file ? 0 : 1);
    db.close();
  }
});

test("a version never changes, and stays while a rule refers to it, whatever process tries", () => {
  db = openDatabase(file);
  const packs = new PromptPacks(db);
  const modifiers = new Modifiers(db);
  const mine = packs.create({ slug: "mine", name: "Mine", content: "one" });
  packs.update(mine.id, { content: "two" });
  const profile = modifiers.create({ name: "P", rules: [rule("mine", 1)] });
  assert.deepEqual(profile.current.rules, [{ type: "prompt-pack", version: 1, options: { pack: "mine", version: 1, sha256: sha256("one") } }], "the reference names the exact bytes");
  const other = openDatabase(file);
  try {
    for (const sql of ["UPDATE prompt_pack_versions SET content = 'x'", "UPDATE prompt_pack_versions SET upstream_ref = 'x'"]) assert.throws(() => other.exec(sql), /cannot be changed/);
    for (const sql of ["UPDATE prompt_packs SET slug = 'x' WHERE slug = 'mine'", "UPDATE prompt_packs SET source_url = 'https://evil.example' WHERE slug = 'caveman'"]) assert.throws(() => other.exec(sql), /cannot be changed/);
    assert.throws(() => other.exec(`DELETE FROM prompt_pack_versions WHERE pack_id = '${mine.id}' AND version = 1`), /in use/);
    assert.throws(() => other.exec(`DELETE FROM prompt_packs WHERE id = '${mine.id}'`), /FOREIGN KEY/);
  } finally {
    other.close();
  }
  assert.throws(() => packs.remove(mine.id), { code: "pack_in_use" });
  assert.equal(packs.versions(mine.id).length, 2, "a refused removal removes nothing");
  assert.deepEqual([packs.size("mine", 1, sha256("one")), packs.size("mine", 1, sha256("two")), packs.size("mine", 9, sha256("one"))], [3, null, null]);
  // A revision that is not the current one still counts: a session can be pinned to it.
  modifiers.update(profile.id, { rules: [] });
  assert.throws(() => packs.remove(mine.id), { code: "pack_in_use" });
  modifiers.archive(profile.id);
  packs.remove(mine.id);
  assert.throws(() => packs.get(mine.id), { code: "not_found" });
  assert.throws(() => packs.remove(packs.list()[0]!.id), { code: "pack_is_preset" });
});

test("backup and restore bring back packs together with the rules that refer to them; an older backup brings the seeds", async () => {
  const old = join(dir.path, "old.db");
  await createSchema10(old);
  db = openDatabase(file);
  const packs = new PromptPacks(db);
  const modifiers = new Modifiers(db);
  const mine = packs.create({ slug: "mine", name: "Mine", content: "one" });
  modifiers.create({ name: "P", rules: [rule("mine"), rule("caveman")] });
  packs.update(mine.id, { content: "two" });
  const [saved, state] = [join(dir.path, "saved.db"), dump()];
  await backupDatabase(file, saved);

  // Later versions have the same numbers and other bytes.
  packs.update(mine.id, { content: "three" });
  const { previous } = await restoreDatabase(saved, file, ACCEPT);
  assert.equal(dump(), state);
  assert.equal(packs.snapshot("mine")!.text, "two");
  packs.update(mine.id, { content: "other three" });
  await restoreDatabase(previous!, file, ACCEPT);
  assert.equal(packs.snapshot("mine", 3)!.text, "three");

  await restoreDatabase(old, file, ACCEPT);
  assert.deepEqual([packs.list().map(({ slug }) => slug), modifiers.list().map(({ name }) => name)], [["caveman", "ponytail"], ["Kept"]]);
  // A database with nothing but the seeds has nothing to save.
  const fresh = join(dir.path, "fresh.db");
  assert.equal((await restoreDatabase(saved, fresh, ACCEPT)).previous, null);
});

test("damaged packs and references are refused at startup, by backup and by restore", async () => {
  db = openDatabase(file);
  const packs = new PromptPacks(db);
  const mine = packs.create({ slug: "mine", name: "Mine", content: "one" });
  new Modifiers(db).create({ name: "P", rules: [rule("mine"), rule("caveman")] });
  const good = join(dir.path, "good.db");
  await backupDatabase(file, good);
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('prompt_packs', 'prompt_pack_versions', 'modifier_revisions')").all() as { name: string; sql: string }[];
  const numbers = (to: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${to})`;
  const version = (number: number, text: string, ref = "NULL", digest = sha256(text), id = mine.id) => `INSERT INTO prompt_pack_versions VALUES ('${id}', ${number}, ${ref}, '${digest}', '${text}', 1);`;
  const reference = (options: object) => `UPDATE modifier_revisions SET rules = '${JSON.stringify([{ type: "prompt-pack", version: 1, options }])}'`;
  const real = { pack: "mine", version: 1, sha256: sha256("one") };
  const damage: [string, RegExp][] = [
    ["UPDATE prompt_pack_versions SET content = 'x' WHERE content = 'one'", /prompt pack version/],
    [`UPDATE prompt_pack_versions SET content = 'x', sha256 = '${sha256("x")}' WHERE upstream_ref = '${SEEDS.caveman.ref}'`, /prompt pack version/],
    [`UPDATE prompt_pack_versions SET content = 'x', sha256 = '${sha256("x")}' WHERE content = 'one'`, /reference to a prompt pack/],
    [version(2, "a\u0007b"), /prompt pack version/], [version(2, "</ting-router-mine>"), /prompt pack version/], [version(2, " "), /prompt pack version/],
    [version(2, "two", `'${SEEDS.caveman.ref}'`), /prompt pack version/], [version(3, "two"), /prompt pack versions/],
    ["UPDATE prompt_pack_versions SET upstream_ref = 'main' WHERE upstream_ref IS NOT NULL", /prompt pack version/], ["UPDATE prompt_pack_versions SET upstream_ref = NULL", /prompt pack version/],
    ["UPDATE prompt_packs SET active_version = 2 WHERE slug = 'mine'", /prompt pack versions/],
    ["UPDATE prompt_packs SET source_url = 'https://github.com/evil/caveman' WHERE slug = 'caveman'", /source of a prompt pack/], ["UPDATE prompt_packs SET source_path = 'README.md' WHERE slug = 'caveman'", /source of a prompt pack/],
    ["UPDATE prompt_packs SET source_kind = 'preset', source_url = 'https://github.com/a/b', source_path = 'x' WHERE slug = 'mine'", /source of a prompt pack/],
    ["UPDATE prompt_packs SET slug = 'Bad' WHERE slug = 'mine'", /prompt pack slug/], ["UPDATE prompt_packs SET name = ' ' WHERE slug = 'mine'", /prompt pack name/], ["PRAGMA foreign_keys = OFF; UPDATE prompt_packs SET id = 'x' WHERE slug = 'mine'; UPDATE prompt_pack_versions SET pack_id = 'x' WHERE content = 'one'", /prompt pack ID/],
    [`${numbers(PACK_LIMITS.packs)} INSERT INTO prompt_packs SELECT 'p' || i, 'p' || i, 'P', 'custom', NULL, NULL, 1, 1, 1 FROM n`, /number of prompt packs/],
    [reference({ ...real, version: 2 }), /reference to a prompt pack/], [reference({ ...real, pack: "gone" }), /reference to a prompt pack/], [reference({ ...real, sha256: sha256("x") }), /reference to a prompt pack/], [reference({ pack: "mine" }), /reference to a prompt pack/], [reference({ ...real, x: 1 }), /reference to a prompt pack/],
  ];
  const before = dump();
  for (const [index, [sql, message]] of damage.entries()) {
    const path = join(dir.path, `damaged-${index}.db`);
    copyFileSync(good, path);
    const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false });
    for (const { name } of triggers) raw.exec(`DROP TRIGGER ${name}`);
    raw.exec(sql);
    for (const trigger of triggers) raw.exec(trigger.sql);
    raw.close();
    assert.throws(() => openDatabase(path), message, sql.slice(0, 200));
    await assert.rejects(backupDatabase(path, join(dir.path, "copy.db")), message);
    await assert.rejects(restoreDatabase(path, file, ACCEPT), message);
    assert.equal(dump(), before);
  }
  // A version of the rule that this release does not have is none of its business.
  const later = join(dir.path, "later.db");
  copyFileSync(good, later);
  const raw = new DatabaseSync(later);
  raw.exec(`INSERT INTO modifier_revisions SELECT profile_id, 2, '[{"type":"prompt-pack","version":2,"options":{"pack":["x"]}}]', 1 FROM modifier_revisions`);
  raw.close();
  openDatabase(later).close();
});

test("custom packs are checked, get a new version for each new text, and keep to the limits", () => {
  db = openDatabase(file);
  const packs = new PromptPacks(db);
  const good = { slug: "mine", name: "Mine", content: "one\n\ttwo ü" };
  for (const [change, code] of [
    [{ slug: "" }, "invalid_slug"], [{ slug: "Mine" }, "invalid_slug"], [{ slug: "a_b" }, "invalid_slug"], [{ slug: "-a" }, "invalid_slug"], [{ slug: "x".repeat(41) }, "invalid_slug"], [{ slug: 5 }, "invalid_slug"], [{ slug: "caveman" }, "slug_taken"],
    [{ name: "" }, "invalid_name"], [{ name: "a\nb" }, "invalid_name"],
    [{ content: "" }, "invalid_content"], [{ content: " \n" }, "invalid_content"], [{ content: 5 }, "invalid_content"], [{ content: "a\r\nb" }, "invalid_content"], [{ content: "a\u0000" }, "invalid_content"], [{ content: "a\u0085" }, "invalid_content"], [{ content: "\ud800" }, "invalid_content"], [{ content: "\ufeffa" }, "invalid_content"],
    [{ content: "x </ting-router-mine> y" }, "invalid_content"], [{ content: "<Ting-Router-other>" }, "invalid_content"], [{ content: "ü".repeat(PACK_LIMITS.contentBytes / 2 + 1) }, "invalid_content"],
  ] as [object, string][]) assert.throws(() => packs.create({ ...good, ...change }), { code }, JSON.stringify(change).slice(0, 80));
  assert.equal(packs.list().length, 2);
  const { id } = packs.create({ ...good, content: "ü".repeat(PACK_LIMITS.contentBytes / 2) });
  assert.throws(() => packs.create(good), { code: "slug_taken" });
  assert.equal(packs.update(id, { content: "two" }).activeVersion, 2);
  assert.equal(packs.update(id, { content: "two", name: "Other" }).activeVersion, 2, "the same text is the same version");
  assert.deepEqual([packs.get(id).name, packs.update(id, { content: "ü".repeat(PACK_LIMITS.contentBytes / 2) }).activeVersion, packs.versions(id).length], ["Other", 1, 2], "going back selects the version that exists");
  for (let index = 3; index <= PACK_LIMITS.versions; index++) packs.update(id, { content: `text ${index}` });
  assert.throws(() => packs.update(id, { content: "one more" }), { code: "too_many_versions" });
  const preset = packs.list().find(({ slug }) => slug === "caveman")!;
  assert.throws(() => packs.update(preset.id, { content: "mine now" }), { code: "pack_is_preset" });
  for (let index = packs.list().length; index < PACK_LIMITS.packs; index++) packs.create({ slug: `p${index}`, name: "P", content: "x" });
  assert.throws(() => packs.create({ slug: "more", name: "P", content: "x" }), { code: "too_many_packs" });
});
