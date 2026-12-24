// Child process for the restore race test: prints the ID of each committed key until stdin closes.
import { setTimeout as delay } from "node:timers/promises";
import { ApiKeys } from "../../server/api-keys.ts";
import { openDatabase } from "../../server/database.ts";

const db = openDatabase(process.argv[2]!);
const keys = new ApiKeys(db);
let running = true;
process.stdin.on("end", () => (running = false)).resume();
while (running) {
  const { key } = keys.create("race");
  process.stdout.write(`${key.id}\n`);
  await delay(1);
}
db.close();
