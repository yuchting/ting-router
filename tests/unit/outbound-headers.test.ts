import assert from "node:assert/strict";
import { test } from "node:test";
import { describeHeaders, outboundHeaders, parseManagedHeaders, parseStoredVendorHeaders, parseVendorHeaderOverrides, resolveVendorHeaderList } from "../../server/outbound-headers.ts";
import { applyVendorHeaderConfig, defaultVendorHeaders } from "../../server/inference/vendor-routes.ts";

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const KEY = "sk-synthetic-provider";

/** What a real client request can carry, including everything that must not travel on. */
const CLIENT = {
  host: "router.example", connection: "keep-alive, x-hop", "x-hop": "1", "keep-alive": "timeout=5", te: "trailers", trailer: "x", "transfer-encoding": "chunked", upgrade: "h2c",
  "content-length": "10", "content-type": "application/json", authorization: "Bearer tr_client", "x-api-key": "tr_client", cookie: "ting_session=secret", "proxy-authorization": "Basic x",
  forwarded: "for=192.0.2.1", via: "1.1 x", "x-forwarded-for": "192.0.2.1", "x-real-ip": "192.0.2.1", origin: "https://router.example", referer: "https://router.example/",
  "user-agent": "VendorApp/1.0", "x-stainless-lang": "js", "x-app": "cli", "openai-organization": "org-client", "openai-project": "proj-client", "accept-encoding": "br", accept: "text/html",
  "anthropic-version": "2023-06-01", "anthropic-beta": "feature-1", "openai-beta": "responses=v1", "x-unknown": "value",
};

test("only protocol headers from the client travel on; everything else is dropped", () => {
  assert.deepEqual(outboundHeaders({ format: "openai-chat", apiKey: KEY, headers: [] }, { client: CLIENT, body: true, stream: true }), {
    accept: "text/event-stream", "openai-beta": "responses=v1", authorization: `Bearer ${KEY}`, "content-type": "application/json", "user-agent": "ting-router", "accept-encoding": "identity",
  });
  assert.deepEqual(outboundHeaders({ format: "anthropic-messages", apiKey: KEY, headers: [] }, { client: CLIENT, body: true, stream: false }), {
    accept: "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "feature-1", "x-api-key": KEY, "content-type": "application/json", "user-agent": "ting-router", "accept-encoding": "identity",
  });
});

test("discovery without a client or key sends protocol defaults only", () => {
  assert.deepEqual(outboundHeaders({ format: "anthropic-messages", apiKey: null, headers: [] }, { body: false, stream: false }), {
    accept: "application/json", "anthropic-version": "2023-06-01", "user-agent": "ting-router", "accept-encoding": "identity",
  });
});

test("a managed default yields to the client and an override does not", () => {
  const managed = (mode: "default" | "override") => [{ name: "anthropic-beta", mode, value: "admin" }];
  const beta = (mode: "default" | "override", client?: typeof CLIENT) =>
    outboundHeaders({ format: "anthropic-messages", apiKey: KEY, headers: managed(mode) }, { ...(client ? { client } : {}), body: true, stream: false })["anthropic-beta"];
  assert.equal(beta("default", CLIENT), "feature-1");
  assert.equal(beta("default"), "admin");
  assert.equal(beta("override", CLIENT), "admin");
  const version = outboundHeaders(
    { format: "anthropic-messages", apiKey: null, headers: [{ name: "anthropic-version", mode: "default", value: "2099-01-01" }] }, { body: false, stream: false },
  );
  assert.equal(version["anthropic-version"], "2099-01-01", "a managed default replaces the protocol default");
});

test("managed headers are normalized, bounded, and cannot name protected headers", () => {
  assert.deepEqual(parseManagedHeaders([{ name: "X-Team", mode: "override", value: " blue " }], []), [{ name: "x-team", mode: "override", value: "blue" }]);
  assert.deepEqual(parseManagedHeaders([{ name: "X-Team", mode: "default" }], [{ name: "x-team", mode: "override", value: "kept" }]), [{ name: "x-team", mode: "default", value: "kept" }]);
  for (const name of [
    "Authorization", "X-API-Key", "Cookie", "Set-Cookie", "Host", "Content-Length", "Content-Type", "Content-Encoding", "Transfer-Encoding", "Connection", "Keep-Alive", "Proxy-Authorization",
    "Proxy-Connection", "TE", "Trailer", "Upgrade", "Expect", "Accept", "Accept-Encoding", "Forwarded", "Via", "X-Forwarded-For", "X-Real-IP", "User-Agent", "X-App", "Originator", "X-Stainless-Lang", "X-Ting-Session-Id", "Origin", "Referer",
  ]) {
    assert.throws(() => parseManagedHeaders([{ name, mode: "override", value: "x" }], []), code("reserved_header"), name);
  }
  const bad: unknown[] = [
    "x", [{ name: "a b", mode: "default", value: "x" }], [{ name: "x-a", mode: "other", value: "x" }], [{ name: "x-a", mode: "default", value: "a\r\nx-b: 1" }],
    [{ name: "x-a", mode: "default", value: "a\u0000" }], [{ name: "x-a", mode: "default", value: "\u00e9" }], [{ name: "x-a", mode: "default", value: "" }], [{ name: "x-a", mode: "default" }],
    [{ name: "x-a", mode: "default", value: "1" }, { name: "X-A", mode: "default", value: "2" }], [{ name: "x-a", mode: "default", value: "x".repeat(5_000) }],
    Array.from({ length: 33 }, (_, i) => ({ name: `x-${i}`, mode: "default", value: "x" })),
  ];
  for (const input of bad) assert.throws(() => parseManagedHeaders(input, []), code("invalid_header"), JSON.stringify(input)?.slice(0, 80));
});

test("a client value that is not plain text is refused, not forwarded", () => {
  assert.throws(
    () => outboundHeaders({ format: "anthropic-messages", apiKey: KEY, headers: [] }, { client: { "anthropic-beta": "a\u0007" }, body: true, stream: false }),
    code("invalid_header"),
  );
});

test("the description matches what is sent and never contains entered values", () => {
  const headers = [{ name: "x-team", mode: "override" as const, value: "entered-value" }];
  const described = describeHeaders({ format: "anthropic-messages", apiKey: KEY, headers });
  assert.equal(JSON.stringify(described).includes(KEY), false);
  assert.equal(JSON.stringify(described).includes("entered-value"), false);
  const sent = outboundHeaders({ format: "anthropic-messages", apiKey: KEY, headers }, { client: CLIENT, body: true, stream: false });
  assert.deepEqual(described.map((header) => header.name).sort(), Object.keys(sent).sort());
  for (const header of described) assert.deepEqual(Object.keys(header), ["name", "value", "source"]);
  assert.equal(described.find((header) => header.name === "x-team")?.source, "managed");
  assert.equal(described.find((header) => header.name === "x-api-key")?.source, "protected");
  assert.equal(described.find((header) => header.name === "anthropic-beta")?.source, "client");
});

test("vendor custom headers diff against defaults, allow editing/deleting built-ins, and block security headers", () => {
  const defaults = defaultVendorHeaders("codex");
  assert.ok(defaults.some((entry) => entry.name === "originator" && entry.value === "codex_cli_rs"));
  assert.ok(defaults.some((entry) => entry.name === "User-Agent"));
  assert.ok(defaults.some((entry) => entry.name === "version"));

  // Unchanged defaults produce an empty diff.
  assert.deepEqual(parseVendorHeaderOverrides("codex", defaults, defaults), { overrides: {}, deleted: [] });

  // Edit User-Agent, delete originator, add X-Custom.
  const config = parseVendorHeaderOverrides("codex", [
    { name: "User-Agent", value: "custom-codex/9.9.9" },
    { name: "version", value: defaults.find((entry) => entry.name === "version")!.value },
    { name: "X-Custom", value: "hello" },
  ], defaults);
  assert.deepEqual(config, {
    overrides: { "User-Agent": "custom-codex/9.9.9", "X-Custom": "hello" },
    deleted: ["originator"],
  });

  // Stored config round-trips validation.
  assert.deepEqual(parseStoredVendorHeaders(config, "codex"), config);

  // Display list merges overrides, omits deleted, and appends custom entries.
  assert.deepEqual(resolveVendorHeaderList(defaults, config), [
    { name: "User-Agent", value: "custom-codex/9.9.9" },
    { name: "version", value: defaults.find((entry) => entry.name === "version")!.value },
    { name: "X-Custom", value: "hello" },
  ]);

  // Runtime map removes deleted built-in and applies overrides case-insensitively.
  assert.deepEqual(
    applyVendorHeaderConfig({ "user-agent": "old", originator: "codex_cli_rs", version: "1", "chatgpt-account-id": "acct" }, config),
    { version: "1", "chatgpt-account-id": "acct", "user-agent": "custom-codex/9.9.9", "x-custom": "hello" },
  );

  // Blocked security headers are refused across vendors, and Google AI Ultra blocks billing-fence headers.
  for (const name of ["Authorization", "X-API-Key", "Cookie", "Host", "Content-Length", "Content-Type", "X-Forwarded-For", "X-Ting-Session-Id", "Proxy-Authorization", "Sec-Fetch-Site"]) {
    assert.throws(() => parseVendorHeaderOverrides("codex", [{ name, value: "x" }], defaults), code("reserved_header"), name);
  }
  for (const name of ["X-Goog-Api-Key", "X-Goog-User-Project", "DPoP"]) {
    assert.throws(() => parseVendorHeaderOverrides("google-ai-ultra", [{ name, value: "x" }], defaultVendorHeaders("google-ai-ultra")), code("reserved_header"), name);
  }
  assert.throws(() => parseVendorHeaderOverrides("codex", [{ name: "x-a", value: "1" }, { name: "X-A", value: "2" }], defaults), code("invalid_header"));
  assert.throws(() => parseStoredVendorHeaders({ overrides: {}, deleted: ["originator"], extra: 1 }, "codex"), code("invalid_header"));
  assert.throws(() => parseStoredVendorHeaders({ overrides: { "x-a": "1" }, deleted: ["x-a"] }, "codex"), code("invalid_header"));
});
