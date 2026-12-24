// Runs in its own process, whose TLS defaults a test has weakened. Prints one JSON object.
import https from "node:https";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../../server/database.ts";
import { Egress } from "../../server/egress.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { parseUpstreamUrl } from "../../server/upstream-url.ts";

export interface TlsClientInput {
  /** Whether plain Node code in this process accepts the untrusted origin. */
  control: string;
  calls: Record<string, { proxyUrl: string | null; url: string }>;
}

const { control, calls } = JSON.parse(process.argv[2]!) as TlsClientInput;
const db = new DatabaseSync(":memory:");
migrate(db);
const results: Record<string, string> = {};

results.control = await new Promise((resolve) => {
  https.get(control, (res) => resolve(`accepted ${res.resume().statusCode}`)).on("error", () => resolve("refused"));
});
for (const [name, { proxyUrl, url }] of Object.entries(calls)) {
  const target = parseUpstreamUrl(url);
  const egress = new Egress(db, new SecretStore(db, "/nonexistent/key"), new Set([target.origin]), { connectTimeoutMs: 2_000 });
  egress.update({ enabled: proxyUrl !== null, proxyUrl, testUrl: "https://www.google.com" });
  try {
    const response = await egress.request({ url: target, method: "GET", headers: { "x-secret": "synthetic" }, signal: AbortSignal.timeout(5_000) });
    results[name] = `status ${response.statusCode}`;
    await response.body.dump();
  } catch (error) {
    results[name] = (error as { code: string }).code;
  } finally {
    await egress.close();
  }
}
db.close();
console.log(JSON.stringify(results));
