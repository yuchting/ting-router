import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Certificate } from "./egress-fixtures.ts";
import type { Listening } from "./proxy.ts";
import { tempDir } from "./temp.ts";
import { freePort } from "./ting.ts";

/** TING_TEST_NGINX wins, then the one of the system. Null if there is none; it is optional for the tests. */
export function findNginx(): string | null {
  const candidates = process.env.TING_TEST_NGINX ? [process.env.TING_TEST_NGINX] : ["nginx", "/usr/sbin/nginx"];
  return candidates.find((path) => spawnSync(path, ["-v"]).status === 0) ?? null;
}

/** The nginx rules of the README for a prefix. They name the address http://127.0.0.1:9175. */
export function readmeRules(mount: string): string {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const rules = [...readme.matchAll(/^```nginx\n(.*?)^```/gms)].map(([, code]) => code!).find((code) => code.includes(` ${mount}/ {`));
  assert.ok(rules, `the README has no nginx rules for ${mount}`);
  assert.match(rules, /http:\/\/127\.0\.0\.1:9175/);
  return rules;
}

/** Runs a real nginx as this user, on loopback, with all of its files in a temporary directory. */
export async function startNginx(binary: string, locations: string, tls?: Certificate): Promise<Listening> {
  const dir = tempDir();
  const port = await freePort();
  mkdirSync(join(dir.path, "tmp"));
  const temp = ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"].map((name) => `${name}_temp_path ${dir.path}/tmp/${name};`).join("\n");
  if (tls) for (const name of ["key", "cert"] as const) writeFileSync(join(dir.path, `${name}.pem`), tls[name], { mode: 0o600 });
  const certificate = tls ? `ssl_certificate ${dir.path}/cert.pem;\nssl_certificate_key ${dir.path}/key.pem;` : "";
  writeFileSync(join(dir.path, "nginx.conf"), `daemon off;
master_process off;
pid ${dir.path}/nginx.pid;
error_log ${dir.path}/error.log;
events {}
http {
access_log off;
${temp}
server {
listen 127.0.0.1:${port}${tls ? " ssl" : ""};
${certificate}
location / { return 418; }
${locations}
}
}
`);
  const child = spawn(binary, ["-p", dir.path, "-e", join(dir.path, "error.log"), "-c", join(dir.path, "nginx.conf")], { stdio: "ignore" });
  const exit = once(child, "exit");
  const origin = `${tls ? "https" : "http"}://127.0.0.1:${port}`;
  // Any answer will do, also a refused certificate.
  const isUp = () => fetch(origin).then(() => true, (error: { cause?: { code?: string } }) => error.cause?.code !== "ECONNREFUSED");
  for (let i = 0; i < 100 && !(await isUp()); i++) {
    if (child.exitCode !== null) throw new Error(`nginx ended: ${readFileSync(join(dir.path, "error.log"), "utf8")}`);
    await delay(50);
  }
  return {
    origin,
    close: async () => {
      child.kill("SIGTERM");
      await exit;
      dir.remove();
    },
  };
}
