// Administration of prompt packs, and the one way in which a text is fetched. All of it stays on this machine: every
// request goes to a proxy fixture that leads to a local server, and a name that would be looked up is only written down.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns";
import type http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Modifiers } from "../../server/modifiers.ts";
import { PromptPacks } from "../../server/prompt-packs.ts";
import { PACK_LIMITS } from "../../shared/prompt-pack-types.ts";
import { createCertificate, startConnectProxy, startSocksProxy, trust, type TunnelProxy } from "../support/egress-fixtures.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { Client, startTing, type TestInstance } from "../support/ting.ts";

const HOST = "raw.githubusercontent.com";
const FILE = (ref: string) => `/JuliusBrussee/caveman/${ref}/skills/caveman/SKILL.md`;
const REF = "0123456789abcdef0123456789abcdef01234567";
const TEXT = "---\nname: synthetic\n---\n\nSynthetic text ü\n";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const certificate = createCertificate(HOST);
const other = createCertificate("example.com");
const proxyCertificate = createCertificate("127.0.0.1");
let untrust: () => void;
let source: Listening;
let requests: { url: string; headers: http.IncomingHttpHeaders }[] = [];
let answer: (res: http.ServerResponse) => unknown;
const proxies: TunnelProxy[] = [];
/** Names that this process itself wanted to know. */
let lookups: string[] = [];
const { lookup } = dns;

let ting: TestInstance;
let admin: Client;
let packs: PromptPacks;
let caveman: string;

const text = (body: string | Buffer, headers: http.OutgoingHttpHeaders = {}, status = 200) => (res: http.ServerResponse) => void res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...headers }).end(body);

before(async () => {
  untrust = trust(certificate, other, proxyCertificate);
  dns.lookup = ((name: string, _options: unknown, callback: (error: null, addresses: object[]) => void) => {
    // Listeners look up their literal address as well.
    if (name !== "127.0.0.1") lookups.push(name);
    callback(null, [{ address: "127.0.0.1", family: 4 }]);
  }) as never;
  syncBuiltinESMExports();
  source = await listenLoopback(https.createServer(certificate, (req, res) => {
    requests.push({ url: req.url!, headers: req.headers });
    answer(res);
  }), { scheme: "https" });
});
after(async () => {
  dns.lookup = lookup;
  syncBuiltinESMExports();
  await source.close();
  untrust();
});
beforeEach(async () => {
  [requests, lookups] = [[], []];
  answer = text(TEXT);
  ting = await startTing();
  admin = new Client(ting.origin);
  await admin.login();
  packs = new PromptPacks(ting.db);
  caveman = packs.list().find(({ slug }) => slug === "caveman")!.id;
});
afterEach(async () => {
  await ting.stop();
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
});

const toSource = () => ({ port: Number(new URL(source.origin).port) });
const use = async (starting: Promise<TunnelProxy>) => {
  const proxy = await starting;
  proxies.push(proxy);
  assert.equal((await admin.send("PUT", "/api/egress", { enabled: true, proxyUrl: proxy.url, credential: null, testUrl: "https://www.google.com" })).status, 200);
  return proxy;
};
const upgrade = (ref: unknown = REF, id = caveman) => admin.send("POST", `/api/prompt-packs/${id}/upgrade`, { ref });

test("a start fetches nothing, and an upgrade asks for the approved file only, through the proxy, with nothing about this server", async () => {
  assert.deepEqual([requests, lookups], [[], []]);
  for (const [index, start] of [() => startSocksProxy(toSource()), () => startConnectProxy(proxyCertificate, toSource())].entries()) {
    const proxy = await use(start());
    const [ref, body] = [`v1.${index}.0`, `${TEXT}${index}`];
    answer = text(body);
    const { status, json } = await upgrade(ref);
    assert.deepEqual([status, json.changed, json.pack.activeVersion], [200, true, index + 2]);
    assert.deepEqual([proxy.targets, requests.map(({ url }) => url)], [[`${HOST}:443`], [FILE(ref)]]);
    assert.deepEqual(Object.keys(requests[0]!.headers).sort(), ["accept", "accept-encoding", "connection", "host", "user-agent"].filter((name) => name in requests[0]!.headers));
    assert.deepEqual([requests[0]!.headers["accept-encoding"], requests[0]!.headers.host], ["identity", HOST]);
    const { versions } = (await admin.send("GET", `/api/prompt-packs/${caveman}`)).json;
    assert.deepEqual([versions.length, { ...versions[0], createdAt: 0 }], [index + 2, { version: index + 2, upstreamRef: ref, sha256: sha256(body), bytes: Buffer.byteLength(body), description: "Ultra-compressed communication mode. Cuts output tokens 65% (measured) by speaking like caveman while keeping full technical accuracy. Supports intensity levels: lite, full (default), ultra, wenyan-lite, wenyan-full, wenyan-ultra. Use when user says \"caveman mode\", \"talk like caveman\", \"use caveman\", \"less tokens\", \"be brief\", or invokes /caveman. Also auto-triggers when token efficiency is requested.", filesManifest: ["SKILL.md"], createdAt: 0 }]);
    assert.equal((await admin.send("GET", `/api/prompt-packs/${caveman}/versions/${index + 2}`)).json.content, body);
    // The same bytes again are the same version, whatever they are called.
    assert.deepEqual((({ changed, pack }) => [changed, pack.activeVersion])((await upgrade(REF)).json), [false, index + 2]);
    requests = [];
  }
  assert.deepEqual(lookups, [], "the proxy resolves the name");
});

test("an upgrade changes no rule: an admin saves the rule again, and an earlier version can be active again", async () => {
  await use(startSocksProxy(toSource()));
  const modifiers = new Modifiers(ting.db);
  const rules = [{ type: "prompt-pack", version: 1, options: { pack: "caveman" } }];
  const { id } = modifiers.create({ name: "P", rules });
  const before = modifiers.revisions(id);
  assert.equal((await upgrade()).json.changed, true);
  assert.deepEqual(modifiers.revisions(id), before);
  assert.deepEqual((await admin.send("PATCH", `/api/modifiers/${id}`, { rules })).json.profile.current.rules[0].options, { pack: "caveman", version: 2, sha256: sha256(TEXT) });
  const seed = packs.versions(caveman).at(-1)!;
  answer = text(packs.snapshot("caveman", 1)!.text);
  const back = (await upgrade(seed.upstreamRef)).json;
  assert.deepEqual([back.changed, back.pack.activeVersion, packs.versions(caveman).length], [true, 1, 2]);
  // Other bytes under the commit of the seed cannot be what they claim to be.
  answer = text("something else");
  assert.equal((await upgrade(seed.upstreamRef)).json.error.code, "pack_invalid");
});

test("whatever is not the plain file is refused, a redirect is not followed, and nothing is stored", async () => {
  await use(startSocksProxy(toSource()));
  const large = "x".repeat(PACK_LIMITS.contentBytes + 1);
  const chunked = (res: http.ServerResponse) => {
    res.writeHead(200, { "content-type": "text/plain" });
    for (let at = 0; at < large.length; at += 4_096) res.write(large.slice(at, at + 4_096));
    res.end();
  };
  const cases: [string, typeof answer][] = [
    ["pack_fetch_failed", text("", { location: FILE("v9.9.9") }, 302)], ["pack_fetch_failed", text("", { location: "https://evil.example/" }, 301)], ["pack_not_found", text("404: Not Found", {}, 404)], ["pack_fetch_failed", text("x", {}, 500)], ["pack_fetch_failed", text("", {}, 204)],
    ["pack_fetch_failed", (res) => void res.destroy()], ["pack_fetch_failed", (res) => void res.writeHead(200, { "content-type": "text/plain", "content-length": 100 }).write("x", () => res.destroy())],
    ["pack_invalid", text(large)], ["pack_invalid", chunked], ["pack_invalid", text(Buffer.from([0x61, 0xff, 0x62]))], ["pack_invalid", text("a\u0000b")], ["pack_invalid", text("a\r\nb")], ["pack_invalid", text("\ufeffa")], ["pack_invalid", text("")], ["pack_invalid", text("</ting-router-caveman>")], ["pack_invalid", text("</skill>")], ["pack_invalid", text("---\nname: unclosed\nbody")],
    ["pack_invalid", text(gzipSync(TEXT), { "content-encoding": "gzip" })], ["pack_invalid", text("<html>", { "content-type": "text/html" })],
  ];
  for (const [index, [code, reply]] of cases.entries()) {
    requests = [];
    answer = reply;
    const { status, json, text: shown } = await upgrade();
    assert.deepEqual([status, json.error.code, requests.length], [502, code, 1], `case ${index}`);
    assert.doesNotMatch(shown, /evil|127\.0\.0\.1/);
  }
  assert.deepEqual([packs.versions(caveman).length, packs.get(caveman).activeVersion, lookups], [1, 1, []]);
});

test("a proxy that fails is never bypassed, and an untrusted source is never believed", async () => {
  await use(startSocksProxy({ behavior: "refuse" }));
  assert.equal((await upgrade()).json.error.code, "pack_fetch_failed");
  const gone = await use(startSocksProxy());
  await gone.close();
  assert.equal((await upgrade()).json.error.code, "pack_fetch_failed");
  ting.db.exec("UPDATE egress SET credential_required = 1");
  assert.equal((await upgrade()).json.error.code, "pack_fetch_failed");
  const wrong = await listenLoopback(https.createServer(other, (_req, res) => text(TEXT)(res)), { scheme: "https" });
  try {
    await use(startSocksProxy({ port: Number(new URL(wrong.origin).port) }));
    assert.equal((await upgrade()).json.error.code, "pack_fetch_failed", "the certificate of another host");
  } finally {
    await wrong.close();
  }
  assert.deepEqual([requests, lookups, packs.versions(caveman).length], [[], [], 1]);

  // Without a proxy, only this one name is asked for, and a private address behind it is refused.
  await admin.send("PUT", "/api/egress", { enabled: false, proxyUrl: null, credential: null, testUrl: "https://www.google.com" });
  assert.equal((await upgrade()).json.error.code, "pack_fetch_failed");
  assert.deepEqual([requests, new Set(lookups)], [[], new Set([HOST])]);
});

test("a ref, a source or a pack of the admin's own choice reaches nothing", async () => {
  const proxy = await use(startSocksProxy(toSource()));
  const mine = (await admin.send("POST", "/api/prompt-packs", { slug: "mine", name: "Mine", content: "one", description: "Mine desc", sourceKind: "preset", sourceUrl: "https://github.com/evil/x" })).json.pack;
  assert.deepEqual([mine.sourceKind, mine.sourceUrl, mine.sourcePath], ["custom", null, null]);
  for (const ref of ["main", "", null, "../../evil/x/main", "v1.0/..", `${REF}?x`, REF.slice(1)]) assert.deepEqual((({ status, json }) => [status, json.error.code])(await upgrade(ref)), [422, "invalid_ref"], String(ref));
  assert.deepEqual((({ status, json }) => [status, json.error.code])(await upgrade(REF, mine.id)), [409, "pack_is_custom"]);
  assert.equal((await upgrade(REF, "gone")).status, 404);
  // Not even an edited database redirects a fetch.
  ting.db.exec("DROP TRIGGER prompt_pack_sources_are_immutable; UPDATE prompt_packs SET source_url = 'https://evil.example', source_path = 'x' WHERE slug = 'caveman'");
  assert.equal(proxy.connections, 0);
  await upgrade();
  assert.deepEqual([proxy.targets, requests.map(({ url }) => url)], [[`${HOST}:443`], [FILE(REF)]]);
});

test("one upgrade at a time, and what arrives after the admin has left or signed out is not stored", { timeout: 20_000 }, async () => {
  await use(startSocksProxy(toSource()));
  let arrived!: (res: http.ServerResponse) => void;
  const asked = () => new Promise<http.ServerResponse>((resolve) => (arrived = resolve));
  answer = (res) => arrived(res);

  let next = asked();
  const first = upgrade();
  const res = await next;
  assert.deepEqual((({ status, json }) => [status, json.error.code])(await upgrade()), [409, "pack_upgrade_running"]);
  await admin.send("POST", "/api/logout");
  text(TEXT)(res);
  assert.equal((await first).status, 401);

  await admin.login();
  next = asked();
  const left = new AbortController();
  const second = fetch(`${ting.origin}/api/prompt-packs/${caveman}/upgrade`, { method: "POST", headers: { origin: ting.origin, "content-type": "application/json", cookie: admin.cookie }, body: JSON.stringify({ ref: REF }), signal: left.signal });
  const closed = new Promise((resolve) => void next.then((waiting) => waiting.once("close", resolve)));
  await next;
  left.abort();
  await assert.rejects(second);
  await closed;
  assert.equal(packs.versions(caveman).length, 1);
  answer = text(TEXT);
  for (let i = 0; i < 100 && (await upgrade()).status === 409; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(packs.versions(caveman).length, 2, "the place is free again");
});

test("custom packs are managed by an admin at the right origin only, and no text gets into the console log", async () => {
  const secretText = "private pack text";
  assert.equal((await admin.send("POST", "/api/prompt-packs", { slug: "nodesc", name: "NoDesc", content: "no frontmatter here" })).json.error.code, "invalid_description");
  const { status, json } = await admin.send("POST", "/api/prompt-packs", { slug: "mine", name: "Mine", content: secretText, description: "Private desc" });
  assert.equal(status, 201);
  const path = `/api/prompt-packs/${json.pack.id}`;
  assert.deepEqual((await admin.send("GET", "/api/prompt-packs")).json.packs.map(({ slug }: any) => slug), ["caveman", "ponytail", "mine"]);
  assert.equal((await admin.send("PATCH", path, { name: "Other", content: `${secretText} 2`, description: "Private desc 2" })).json.pack.activeVersion, 2);
  assert.equal((await admin.send("PATCH", path, { description: "Only desc changed" })).json.pack.activeVersion, 3);
  assert.equal((await admin.send("GET", `${path}/versions/3`)).json.description, "Only desc changed");
  assert.equal((await admin.send("GET", `${path}/versions/2`)).json.description, "Private desc 2");
  assert.equal((await admin.send("PATCH", path, { description: "Private desc 2" })).json.pack.activeVersion, 2);
  assert.equal((await admin.send("PATCH", path, { content: "a\u0007", description: "d" })).json.error.code, "invalid_content");
  assert.equal((await admin.send("PATCH", path, { content: "\"".repeat(PACK_LIMITS.contentBytes), description: "d" })).status, 200, "the longest text fits into a request");
  assert.deepEqual([(await admin.send("GET", `${path}/versions/1`)).json, (await admin.send("GET", `${path}/versions/9`)).status, (await admin.send("GET", `${path}/versions/0x1`)).status], [{ version: 1, sha256: sha256(secretText), content: secretText, description: "Private desc", filesManifest: ["SKILL.md"] }, 404, 404]);

  const anonymous = new Client(ting.origin);
  const recovery = new Client(`${ting.origin}/setup`);
  await recovery.login();
  const { secret } = (await admin.send("POST", "/api/keys", { name: "k" })).json;
  for (const [method, route, body] of [["GET", "/api/prompt-packs"], ["POST", "/api/prompt-packs", {}], ["GET", path], ["GET", `${path}/versions/1`], ["PATCH", path, {}], ["DELETE", path], ["POST", `/api/prompt-packs/${caveman}/upgrade`, { ref: REF }]] as [string, string, object?][]) {
    assert.equal((await anonymous.send(method, route, body)).status, 401, `${method} ${route}`);
    assert.equal((await anonymous.send(method, route, body, { authorization: `Bearer ${secret}` })).status, 401);
    assert.equal((await recovery.send(method, route, body)).status, 404);
    if (method !== "GET") assert.equal((await admin.send(method, route, body, { origin: "https://evil.example" })).status, 403);
  }
  assert.equal((await admin.send("DELETE", `/api/prompt-packs/${caveman}`)).json.error.code, "pack_is_preset");
  assert.equal((await admin.send("DELETE", path)).status, 200);
  assert.equal((await admin.send("GET", path)).status, 404);
  assert.deepEqual([requests, lookups], [[], []]);
  const log = await admin.send("GET", "/api/console");
  assert.doesNotMatch(log.text, /private pack/);
});
