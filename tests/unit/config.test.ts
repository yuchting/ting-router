import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../../server/config.ts";

test("defaults come from the real configuration loader", () => {
  const config = loadConfig({});
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 9175);
  assert.equal(config.tlsProxyPort, null, "the TLS proxy listener is opt-in");
});

test("host and port are configurable, including the IPv6 wildcard", () => {
  assert.deepEqual(loadConfig({ TING_HOST: "::", TING_PORT: "8080", TING_DATA_DIR: "/srv/ting" }), {
    host: "::", port: 8080, tlsProxyPort: null, dataDir: "/srv/ting",
  });
  assert.equal(loadConfig({ TING_HOST: "localhost" }).host, "localhost");
});

test("invalid settings fail loudly", () => {
  for (const port of ["0", "65536", "1.5", "abc", "-1", ""]) assert.throws(() => loadConfig({ TING_PORT: port }), /TING_PORT/);
  for (const host of ["", "[::]", "a b", "http://x"]) assert.throws(() => loadConfig({ TING_HOST: host }), /TING_HOST/);
});

test("the TLS proxy listener needs its own valid port", () => {
  assert.equal(loadConfig({ TING_TLS_PROXY_PORT: "9176" }).tlsProxyPort, 9176);
  for (const port of ["", "0", "x", "9175"]) assert.throws(() => loadConfig({ TING_TLS_PROXY_PORT: port }), /TING_TLS_PROXY_PORT/);
});
