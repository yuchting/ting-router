import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidPublicUrlError, parsePublicBaseUrl, resolveTarget } from "../../shared/mount.ts";

test("splits a public URL into origin and mount path", () => {
  assert.deepEqual(parsePublicBaseUrl("https://example.com"), {
    origin: "https://example.com",
    mountPath: "",
    href: "https://example.com",
  });
  assert.deepEqual(parsePublicBaseUrl("https://example.com:8443/tools/ting/"), {
    origin: "https://example.com:8443",
    mountPath: "/tools/ting",
    href: "https://example.com:8443/tools/ting",
  });
  assert.equal(parsePublicBaseUrl("https://Example.com:443/ting").href, "https://example.com/ting");
  assert.equal(parsePublicBaseUrl("http://[::1]:9175").origin, "http://[::1]:9175");
});

test("accepts plain HTTP for a LAN address with the same rules", () => {
  assert.deepEqual(parsePublicBaseUrl("http://192.168.1.4:9175/tools/ting/"), {
    origin: "http://192.168.1.4:9175",
    mountPath: "/tools/ting",
    href: "http://192.168.1.4:9175/tools/ting",
  });
  assert.equal(parsePublicBaseUrl("http://Router.lan:80/ting").href, "http://router.lan/ting");
  assert.equal(parsePublicBaseUrl("http://[fd00::4]:9175").href, "http://[fd00::4]:9175");
});

test("rejects ambiguous, encoded and reserved public URLs", () => {
  const invalid = [
    "", " https://example.com", "example.com", "/ting", "ftp://example.com", "javascript:alert(1)",
    "https://user:pw@example.com", "https://example.com/?a=1", "https://example.com/#x",
    "https://example.com//", "https://example.com/a//b", "https://example.com/a/../b", "https://example.com/./a",
    "https://example.com/%74ing", "https://example.com/a%2Fb", "https://example.com/a\\b", "https://example.com/a b",
    "https://example.com/a;b", "https://example.com/\u00e9", "https://example.com/.well-known",
    "https://example.com/setup", "https://example.com/_next", "https://example.com/x/_next/y",
    "https://example.com/api", "https://example.com/v1", "https://example.com/SETUP", "https://example.com/a/API",
    "http://0x7f.1", "http://192.168.1", "http://user@192.168.1.4", "http://192.168.1.4/a/../b", "http://192.168.1.4/setup", "http://192.168.1.4/%2e",
    `https://example.com/${"a".repeat(300)}`, "https://example.com/a/b/c/d/e/f/g/h/i",
  ];
  for (const value of invalid) {
    assert.throws(() => parsePublicBaseUrl(value), InvalidPublicUrlError, value);
  }
  assert.throws(() => parsePublicBaseUrl(42), InvalidPublicUrlError);
});

test("resolves request targets on segment boundaries only", () => {
  assert.deepEqual(resolveTarget("/", ""), { kind: "app", path: "/", search: "" });
  assert.deepEqual(resolveTarget("/keys?a=%2F", ""), { kind: "app", path: "/keys", search: "?a=%2F" });
  assert.deepEqual(resolveTarget("/ting", "/ting"), { kind: "app", path: "/", search: "" });
  assert.deepEqual(resolveTarget("/ting/", "/ting"), { kind: "app", path: "/", search: "" });
  assert.deepEqual(resolveTarget("/ting/v1/x?q", "/ting"), { kind: "app", path: "/v1/x", search: "?q" });
  assert.deepEqual(resolveTarget("/tingle", "/ting"), { kind: "outside" });
  assert.deepEqual(resolveTarget("/", "/ting"), { kind: "outside" });
  assert.deepEqual(resolveTarget("/TING", "/ting"), { kind: "outside" });
});

test("keeps recovery fixed and never nested below the mount", () => {
  for (const mount of ["", "/ting"]) {
    assert.deepEqual(resolveTarget("/setup", mount), { kind: "recovery", path: "/", search: "" });
    assert.deepEqual(resolveTarget("/setup/api/session", mount), { kind: "recovery", path: "/api/session", search: "" });
  }
  assert.deepEqual(resolveTarget("/setups", "/ting"), { kind: "outside" });
});

test("rejects ambiguous request targets before routing", () => {
  for (const target of ["//evil.example", "/a//b", "/ting/../setup", "/%73etup", "/ting/%2e%2e/x", "/a\\b", "http://x/ting", "*", ""]) {
    assert.deepEqual(resolveTarget(target, "/ting"), { kind: "malformed" }, target);
  }
});
