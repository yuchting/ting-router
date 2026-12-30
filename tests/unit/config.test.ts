import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../server/config.ts";

test("defaults come from the real configuration loader", () => {
  const config = loadConfig({});
  assert.equal(config.host, "127.0.0.1", "other machines reach it only if the operator says so");
  assert.equal(config.port, 9175);
  assert.equal(config.tlsProxyPort, null, "the TLS proxy listener is opt-in");
});

test("host and port are configurable, including the IPv6 wildcard", () => {
  assert.deepEqual(loadConfig({ TING_HOST: "::", TING_PORT: "8080", TING_DATA_DIR: "/srv/ting" }), {
    host: "::", port: 8080, tlsProxyPort: null, dataDir: "/srv/ting", historyDir: "/srv/ting", keyFile: "/srv/ting/provider.key", privateUpstreams: new Set(),
    context: { path: "/srv/ting/context.db", maxBytes: 512 * 1024 * 1024, ttlMs: 7 * 24 * 60 * 60 * 1000 },
  });
  assert.equal(loadConfig({ TING_DATA_DIR: "/srv/ting", TING_HISTORY_DIR: "/mnt/history" }).historyDir, "/mnt/history");
  for (const host of ["localhost", "0.0.0.0", "192.168.1.4", "::1", "2001:db8::1"]) assert.equal(loadConfig({ TING_HOST: host }).host, host);
});

test("without a setting, and with a relative one, the data directory counts from the working directory", () => {
  for (const env of [{}, { TING_DATA_DIR: "./data" }]) {
    const { dataDir, historyDir, keyFile } = loadConfig(env);
    assert.deepEqual([dataDir, historyDir, keyFile], [resolve("data"), resolve("data"), resolve("data/provider.key")]);
  }
});

test("invalid settings fail loudly", () => {
  for (const port of ["0", "65536", "1.5", "abc", "-1", ""]) assert.throws(() => loadConfig({ TING_PORT: port }), /TING_PORT/);
  for (const host of ["", "[::]", "a b", "http://x"]) assert.throws(() => loadConfig({ TING_HOST: host }), /TING_HOST/);
});

test("the TLS proxy listener needs its own valid port", () => {
  assert.equal(loadConfig({ TING_TLS_PROXY_PORT: "9176" }).tlsProxyPort, 9176);
  for (const port of ["", "0", "x", "9175"]) assert.throws(() => loadConfig({ TING_TLS_PROXY_PORT: port }), /TING_TLS_PROXY_PORT/);
});

test("private upstreams are exact origins and the key file can live elsewhere", () => {
  const config = loadConfig({ TING_PRIVATE_UPSTREAMS: "http://127.0.0.1:11434, https://10.0.0.5", TING_KEY_FILE: "/etc/ting/key" });
  assert.deepEqual(config.privateUpstreams, new Set(["http://127.0.0.1:11434", "https://10.0.0.5"]));
  assert.equal(config.keyFile, "/etc/ting/key");
  for (const value of ["*", "127.0.0.1", "http://127.0.0.1/", "http://127.0.0.1/v1", "http://a@b", "socks5://a", "10.0.0.0/8"]) {
    assert.throws(() => loadConfig({ TING_PRIVATE_UPSTREAMS: value }), /TING_PRIVATE_UPSTREAMS/, value);
  }
});

test("the context store is in the data directory, in one of its own, or at an exact path, which wins", () => {
  const path = (env: Record<string, string>) => loadConfig({ TING_DATA_DIR: "/srv/ting", ...env }).context.path;
  assert.equal(path({}), "/srv/ting/context.db");
  assert.equal(path({ TING_CONTEXT_DIR: "/mnt/context" }), "/mnt/context/context.db");
  assert.equal(path({ TING_CONTEXT_DIR: "/mnt/context", TING_CONTEXT_DB: "/mnt/other/state.db" }), "/mnt/other/state.db");
  assert.equal(path({ TING_CONTEXT_DIR: "./context" }), resolve("context/context.db"));
  for (const name of ["TING_CONTEXT_DIR", "TING_CONTEXT_DB"]) assert.throws(() => loadConfig({ [name]: "" }), new RegExp(`${name} must not be empty`));
});

test("the limits of the context store are whole numbers in a range, and the message names both", () => {
  const { context } = loadConfig({ TING_CONTEXT_MAX_MB: "64", TING_CONTEXT_TTL_DAYS: "30" });
  assert.deepEqual([context.maxBytes, context.ttlMs], [64 * 1024 * 1024, 30 * 24 * 60 * 60 * 1000]);
  for (const value of ["", "0", "-1", "1.5", "1e3", "0x10", " 5", "05", "abc", "1048577"]) assert.throws(() => loadConfig({ TING_CONTEXT_MAX_MB: value }), /TING_CONTEXT_MAX_MB must be a whole number between 1 and 1048576/, value);
  for (const value of ["", "0", "-1", "7d", "3651", "99999999999999999999"]) assert.throws(() => loadConfig({ TING_CONTEXT_TTL_DAYS: value }), /TING_CONTEXT_TTL_DAYS must be a whole number between 1 and 3650/, value);
  assert.equal(loadConfig({ TING_CONTEXT_MAX_MB: "1048576" }).context.maxBytes, 2 ** 40);
});
