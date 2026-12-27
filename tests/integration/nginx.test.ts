// The nginx rules of the README in a real nginx, without a browser or a build. Skipped where nginx is not installed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import { ApiKeys } from "../../server/api-keys.ts";
import { createFixtureRoutes } from "../support/fixture-routes.ts";
import { findNginx, readmeRules, startNginx } from "../support/nginx.ts";
import type { Listening } from "../support/proxy.ts";
import { startTing, type TestInstance } from "../support/ting.ts";

const nginx = findNginx();
const options = { skip: nginx ? false : "no nginx" };
const guide = readFileSync(new URL("../../docs/deployment.md", import.meta.url), "utf8");
/** The line that tells the server the address as the browser has sent it. */
const ORIGINAL = /^ *proxy_set_header X-Ting-Original-Uri \$request_uri;.*\n/m;

let ting: TestInstance;
let proxy: Listening | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await ting.stop();
});

async function start(rules: string, mount: string | null): Promise<void> {
  const fixtures = createFixtureRoutes({ aborted: 0, authorize: () => false });
  ting = await startTing({ extraRoutes: async (context) => context.path.startsWith("/fixture/") && fixtures(context) });
  proxy = await startNginx(nginx!, rules.replaceAll("http://127.0.0.1:9175", ting.origin));
  if (mount !== null) ting.publicUrl.set(proxy.origin + mount);
}

/** fetch() would normalize the path. */
function ask(path: string, method = "GET", headers: Record<string, string> = {}): Promise<{ status: number; location: string | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(proxy!.origin);
    http.request({ hostname, port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, text }));
    }).on("error", reject).end(method === "POST" ? "{}" : undefined);
  });
}

for (const mount of ["/ting-router", "/ting"]) {
  for (const configured of [true, false]) {
    test(`nginx for ${mount}, ${configured ? "with" : "without"} a public URL: one spelling for each page, and the query as it was sent`, options, async () => {
      await start(readmeRules(mount), configured ? mount : null);
      const { secret } = new ApiKeys(ting.db).create("client");
      const query = "?a=1&b=%2Fx%20y&c=//z/../w";
      assert.equal((await ask(`${mount}/login`)).text, "page /login");
      assert.equal((await ask(`${mount}/`)).location, `${mount}/login`);
      assert.equal((await ask(`${mount}/keys/${query}`)).location, `${mount}/keys${query}`);
      assert.equal(JSON.parse((await ask(`${mount}/fixture/echo${query}`, "POST", { "content-type": "application/json" })).text).search, query);
      assert.equal((await ask(`${mount}/v1/models`, "GET", { "x-api-key": secret })).status, 200);
      assert.equal((await ask(`${mount}/v1/v1/models`, "GET", { "x-api-key": secret })).status, 200);
      // The slash is added on the same origin, whatever Host says.
      for (const search of ["", query]) {
        const slash = await ask(`${mount}${search}`, "GET", { host: "elsewhere.example:1" });
        assert.deepEqual([slash.status, slash.location], [308, `${mount}/${search}`]);
      }
      // nginx answers here, not the server: other spellings of the mount root are refused without a redirect.
      for (const path of [`/${mount}`, `/%74${mount.slice(2)}`]) {
        for (const search of ["", query]) {
          const answer = await ask(path + search);
          assert.deepEqual([answer.status, answer.location], [400, undefined], path + search);
        }
      }
      // Other spellings of the same path open neither a page nor the API, and are never redirected.
      for (const path of [`${mount}//login`, `${mount}/./login`, `${mount}/x/../login`, `${mount}/%6cogin`, `/x/..${mount}/login`, `/${mount}/login`, `${mount}//v1/models`, `${mount}/v1//v1/models`, `${mount}/v1/%6dodels`, `${mount}/api//session`]) {
        const answer = await ask(path, "GET", { "x-api-key": secret });
        assert.deepEqual([answer.status, answer.location, "error" in JSON.parse(answer.text)], [400, undefined, true], path);
      }
      // The prefix counts once, and only the whole segment.
      for (const path of [`${mount}${mount}/login`, `${mount}/setup`]) assert.equal((await ask(path)).status, 404, path);
      assert.equal((await ask(`${mount}s/login`)).status, 418);
      const v1v1Messages = await ask(`${mount}/v1/v1/messages`, "POST", { "content-type": "application/json" });
      assert.deepEqual([v1v1Messages.status, v1v1Messages.location], [401, undefined]);
      for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses", "/v1/messages/", "/v1/v1/messages/", "//v1/messages"]) {
        const answer = await ask(mount + path, "POST", { "content-type": "application/json" });
        assert.ok([400, 401, 404].includes(answer.status), path);
        assert.equal(answer.location, undefined, path);
      }
      // A client cannot replace what nginx says.
      const forged = { "x-forwarded-prefix": "/evil", "x-ting-original-uri": "/evil/login" };
      assert.equal((await ask(`${mount}/login`, "GET", forged)).text, "page /login");
    });
  }
}

test("nginx rules without the original address go on working, but only nginx decides about other spellings", options, async () => {
  const rules = readmeRules("/ting-router");
  assert.match(rules, ORIGINAL);
  await start(rules.replace(ORIGINAL, ""), "/ting-router");
  const { secret } = new ApiKeys(ting.db).create("client");
  assert.equal((await ask("/ting-router/")).location, "/ting-router/login");
  assert.equal((await ask("/ting-router/login")).text, "page /login");
  assert.equal((await ask("/ting-router/v1/models", "GET", { "x-api-key": secret })).status, 200);
  assert.equal((await ask("/ting-router/v1/messages", "POST")).status, 401);
  assert.equal((await ask("/ting-router/ting-router/login")).status, 404);
  // The limit that the README names: nginx has made it "/login" already.
  assert.equal((await ask("/ting-router//login")).text, "page /login");
});

test("without the location for the mount root, nginx adds the slash itself, for every spelling", options, async () => {
  const rules = readmeRules("/ting").replace(/^location = \/ting \{\n.*?^\}\n/ms, "");
  assert.doesNotMatch(rules, /location =/);
  await start(rules, "/ting");
  // The exception that the README names. The server sees only the request that follows.
  for (const path of ["/ting", "//ting"]) {
    const answer = await ask(`${path}?a=1&b=%2Fx`);
    assert.equal(answer.status, 301, path);
    const { pathname, search } = new URL(answer.location!, proxy!.origin);
    assert.equal(pathname + search, "/ting/?a=1&b=%2Fx", path);
  }
  assert.equal((await ask("//ting/login")).status, 400);
});

test("the check of the deployment guide passes with a rule that keeps the prefix, and fails if management or API requests do not arrive", options, async () => {
  const block = /^```sh\n(# Check through the proxy\.\n.*?)^```/ms.exec(guide)?.[1];
  assert.ok(block);
  const check = (publicUrl: string) => promisify(execFile)("sh", ["-c", block.replace(/^PUBLIC_URL=.*$/m, `PUBLIC_URL='${publicUrl}'`)]).then(({ stdout }) => /^OK: /m.test(stdout), () => false);
  await start(readmeRules("/ting"), "/ting");
  assert.equal(await check(`${proxy!.origin}/ting`), true);
  await proxy!.close();
  // As with a release that does not know X-Forwarded-Prefix.
  proxy = await startNginx(nginx!, `location /ting/ { proxy_pass ${ting.origin}/; }`);
  ting.publicUrl.set(`${proxy.origin}/ting`);
  assert.equal(await check(`${proxy.origin}/ting`), false);
});
