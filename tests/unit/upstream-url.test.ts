import assert from "node:assert/strict";
import { test } from "node:test";
import { assertReachable, isPublicAddress, parseProxyUrl, parseUpstreamUrl, publicLookup } from "../../server/upstream-url.ts";

const none: ReadonlySet<string> = new Set();
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test("a base URL is accepted only in one exact spelling", () => {
  assert.equal(parseUpstreamUrl("https://api.example.com/v1").href, "https://api.example.com/v1");
  assert.equal(parseUpstreamUrl("https://api.example.com/v1/").href, "https://api.example.com/v1");
  assert.equal(parseUpstreamUrl("https://api.example.com").href, "https://api.example.com");
  assert.equal(parseUpstreamUrl("https://api.example.com:443/a").origin, "https://api.example.com");
  assert.equal(parseUpstreamUrl("http://[::1]:8080/v1").origin, "http://[::1]:8080");
  for (const input of [
    "", 7, null, "api.example.com", "ftp://api.example.com", "https://user@api.example.com", "https://user:pass@api.example.com",
    "https://api.example.com/v1?key=1", "https://api.example.com/v1#x", "https://api.example.com/a/../b", "https://api.example.com/a//b",
    "https://api.example.com/%2e%2e/b", "https://api.example.com\\@other.example", "https:/api.example.com", "https://api.example.com/a b",
    "https://\u0435xample.com", "https://api.example.com\n", "https://0x7f.1/v1", "https://2130706433/", "https://api.example.com:99999", `https://api.example.com/${"a".repeat(600)}`,
  ]) {
    assert.throws(() => parseUpstreamUrl(input), code("invalid_upstream_url"), String(input));
  }
});

test("only globally routable addresses count as public", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::1"]) assert.equal(isPublicAddress(address), true, address);
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.168.1.1",
    "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:7f00:1::", "2001::1", "not-an-ip",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("plain HTTP, internal names and private addresses need an exact allowed origin", () => {
  const reach = (url: string, allowed = none) => assertReachable(parseUpstreamUrl(url), allowed);
  reach("https://api.example.com/v1");
  reach("https://8.8.8.8/v1");
  for (const url of [
    "http://api.example.com/v1", "https://127.0.0.1/v1", "https://[::1]/v1", "https://10.0.0.5/v1", "https://localhost/v1", "https://ollama/v1",
    "https://a.localhost/v1", "https://nas.local/v1", "https://metadata.google.internal/", "https://api.example.com./v1",
  ]) {
    assert.throws(() => reach(url), code("upstream_not_allowed"), url);
  }
  const allowed = new Set(["http://127.0.0.1:11434"]);
  reach("http://127.0.0.1:11434/v1", allowed);
  for (const url of ["https://127.0.0.1:11434/v1", "http://127.0.0.1:11435/v1", "http://127.0.0.1/v1", "http://localhost:11434/v1"]) {
    assert.throws(() => reach(url, allowed), code("upstream_not_allowed"), url);
  }
});

test("a DNS answer is used only when every address in it is public", async () => {
  const answers: Record<string, { address: string; family: number }[]> = {
    good: [{ address: "8.8.8.8", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }],
    mixed: [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }],
    empty: [],
  };
  const lookup = publicLookup((name, _options, callback) => callback(null, answers[name]!));
  const ask = (name: string, all: boolean) =>
    new Promise<unknown>((resolve, reject) => lookup(name, { all }, (error, address, family) => (error ? reject(error) : resolve(all ? address : [address, family]))));
  assert.deepEqual(await ask("good", true), answers.good);
  assert.deepEqual(await ask("good", false), ["8.8.8.8", 4]);
  await assert.rejects(ask("mixed", true), code("upstream_not_allowed"));
  await assert.rejects(ask("mixed", false), code("upstream_not_allowed"));
  await assert.rejects(ask("empty", true), code("upstream_not_allowed"));
});

test("proxy addresses are SOCKS5 or HTTPS origins without credentials", () => {
  assert.deepEqual(parseProxyUrl("socks5://127.0.0.1:1080"), { kind: "socks5", hostname: "127.0.0.1", port: 1080, href: "socks5://127.0.0.1:1080" });
  assert.deepEqual(parseProxyUrl("socks5://proxy.example"), { kind: "socks5", hostname: "proxy.example", port: 1080, href: "socks5://proxy.example:1080" });
  assert.deepEqual(parseProxyUrl("https://Proxy.example:8443/"), { kind: "https", hostname: "proxy.example", port: 8443, href: "https://proxy.example:8443" });
  assert.deepEqual(parseProxyUrl("https://[::1]"), { kind: "https", hostname: "::1", port: 443, href: "https://[::1]:443" });
  for (const input of ["http://proxy.example:3128", "socks4://a:1", "socks5h://a:1", "socks5://u:p@a:1", "https://u@a", "https://a/path", "https://a?x", "a:1", "", null, "https://a:0", "https://a:70000", "socks5://[zz]:1"]) {
    assert.throws(() => parseProxyUrl(input), code("invalid_proxy_url"), String(input));
  }
});
