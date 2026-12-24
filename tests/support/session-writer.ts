// Child process for the race between first requests: pins 40 sessions and prints the revision of each.
import { setTimeout as delay } from "node:timers/promises";
import { openDatabase } from "../../server/database.ts";
import { Modifiers } from "../../server/modifiers.ts";
import { SessionBindings } from "../../server/session-bindings.ts";
import { markRule } from "./combo.ts";

const [path, keyId, comboId, profileId] = process.argv.slice(2) as [string, string, string, string];
const db = openDatabase(path);
const sessions = new SessionBindings(db);
const modifiers = new Modifiers(db, [markRule]);
for (let index = 0; index < 40; index++) {
  const digest = Buffer.alloc(32, index);
  process.stdout.write(`${sessions.resolve(keyId, comboId, "best", { source: "ting", digest }).revision}\n`);
  modifiers.update(profileId, { rules: [{ type: "test-mark", version: 1, options: { text: `${process.pid} ${index}` } }] });
  await delay(1);
}
db.close();
