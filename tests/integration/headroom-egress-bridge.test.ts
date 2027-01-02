import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, test } from "node:test";
import tls from "node:tls";
import { promisify } from "node:util";
import { openDatabase } from "../../server/database.ts";
import { Egress, EgressError } from "../../server/egress.ts";
import { SecretStore } from "../../server/secret-store.ts";
import { startEgressProxyBridge, type EgressProxyBridge } from "../../server/sidecars/egress-bridge.ts";
import { createCertificate, startConnectProxy, startSocksProxy, trust, type TunnelProxy } from "../support/egress-fixtures.ts";
import { listenLoopback, type Listening } from "../support/proxy.ts";
import { tempDir } from "../support/temp.ts";

const execFileAsync = promisify(execFile);

const CREDENTIAL = { username: "proxy-user", password: "proxy-secret-value" };
const originCert = createCertificate("origin.example", "pypi.fixture", "127.0.0.1");
const proxyCert = createCertificate("127.0.0.1");
const untrustedCert = createCertificate("pypi.fixture", "127.0.0.1");

const PKG_NAME = "synthetic_pkg";
const PKG_VERSION = "1.0.0";
const WHEEL_FILENAME = `${PKG_NAME}-${PKG_VERSION}-py3-none-any.whl`;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a valid uncompressed (ZIP_STORED) archive in memory. */
function buildStoredZip(files: Record<string, Buffer>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(content.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localChunks.push(localHeader, nameBuf, content);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(content.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralChunks.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + content.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const entryCount = Object.keys(files).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function buildSyntheticWheel(): { bytes: Buffer; sha256: string } {
  const distInfo = `${PKG_NAME}-${PKG_VERSION}.dist-info`;
  const initPy = Buffer.from('MARKER = "from-synthetic-wheel"\n', "utf8");
  const metadata = Buffer.from(
    `Metadata-Version: 2.1\nName: ${PKG_NAME}\nVersion: ${PKG_VERSION}\n`,
    "utf8",
  );
  const wheelMeta = Buffer.from(
    "Wheel-Version: 1.0\nGenerator: ting-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    "utf8",
  );
  const recordEntry = (name: string, buf: Buffer) =>
    `${name},sha256=${createHash("sha256").update(buf).digest("base64url")},${buf.length}`;
  const files: Record<string, Buffer> = {
    [`${PKG_NAME}/__init__.py`]: initPy,
    [`${distInfo}/METADATA`]: metadata,
    [`${distInfo}/WHEEL`]: wheelMeta,
  };
  const record = Buffer.from(
    [
      recordEntry(`${PKG_NAME}/__init__.py`, initPy),
      recordEntry(`${distInfo}/METADATA`, metadata),
      recordEntry(`${distInfo}/WHEEL`, wheelMeta),
      `${distInfo}/RECORD,,`,
      "",
    ].join("\n"),
    "utf8",
  );
  files[`${distInfo}/RECORD`] = record;
  const bytes = buildStoredZip(files);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function rawHttpRequest(
  host: string,
  port: number,
  raw: string,
): Promise<{ statusLine: string; headers: string; body: string }> {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    let data = "";
    socket.on("error", reject);
    socket.on("connect", () => socket.write(raw));
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n\r\n")) {
        socket.end();
      }
    });
    socket.on("close", () => {
      const idx = data.indexOf("\r\n\r\n");
      const head = idx >= 0 ? data.slice(0, idx) : data;
      const body = idx >= 0 ? data.slice(idx + 4) : "";
      const [statusLine = "", ...rest] = head.split("\r\n");
      resolve({ statusLine, headers: rest.join("\r\n"), body });
    });
  });
}

async function httpsGetViaConnectBridge(
  bridge: EgressProxyBridge,
  targetHost: string,
  targetPort: number,
  path: string,
): Promise<{ status: number; body: string }> {
  const proxy = new URL(bridge.proxyUrl);
  const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
  return await new Promise((resolve, reject) => {
    const socket = net.connect(bridge.port, bridge.host);
    socket.on("error", reject);
    socket.once("connect", () => {
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
      );
    });
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const statusLine = head.slice(0, head.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01] 200\b/.test(statusLine)) {
        socket.destroy();
        reject(new Error(`CONNECT failed: ${statusLine}`));
        return;
      }
      const isIp = net.isIP(targetHost) !== 0;
      const secure = tls.connect({
        socket,
        ...(isIp
          ? { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert) }
          : { servername: targetHost }),
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      });
      secure.on("error", reject);
      secure.once("secureConnect", () => {
        secure.write(`GET ${path} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: close\r\n\r\n`);
      });
      let resp = "";
      secure.on("data", (buf) => (resp += buf.toString("utf8")));
      secure.on("end", () => {
        const split = resp.indexOf("\r\n\r\n");
        const firstLine = resp.slice(0, resp.indexOf("\r\n"));
        const code = Number(firstLine.split(" ")[1] ?? "0");
        resolve({ status: code, body: split >= 0 ? resp.slice(split + 4) : "" });
      });
    };
    socket.on("data", onData);
  });
}

const wheel = buildSyntheticWheel();
let untrust: () => void;
let origin: Listening;
let plainOrigin: Listening;
let originHits = 0;
let plainHits = 0;
let dir: ReturnType<typeof tempDir>;
let db: DatabaseSync;
let egress: Egress;
let bridge: EgressProxyBridge | null = null;
const proxies: TunnelProxy[] = [];
let certFileDir: string;
let certFilePath: string;

before(async () => {
  untrust = trust(originCert, proxyCert);
  certFileDir = mkdtempSync(join(tmpdir(), "ting-cert-"));
  certFilePath = join(certFileDir, "ca.pem");
  writeFileSync(certFilePath, originCert.cert, "utf8");

  const httpsServer = https.createServer(originCert, (req, res) => {
    originHits += 1;
    if (req.url === "/hello") {
      const payload = Buffer.from("tunnel-ok", "utf8");
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(payload.length) }).end(payload);
      return;
    }
    if (req.url === "/simple/" || req.url === "/simple") {
      res.writeHead(200, { "content-type": "text/html" }).end(
        '<!doctype html><html><body><a href="synthetic-pkg/">synthetic-pkg</a></body></html>',
      );
      return;
    }
    if (req.url === "/simple/synthetic-pkg/" || req.url === "/simple/synthetic-pkg") {
      res.writeHead(200, { "content-type": "text/html" }).end(
        `<!doctype html><html><body><a href="/packages/${WHEEL_FILENAME}#sha256=${wheel.sha256}">${WHEEL_FILENAME}</a></body></html>`,
      );
      return;
    }
    if (req.url === `/packages/${WHEEL_FILENAME}`) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(wheel.bytes.length),
      }).end(wheel.bytes);
      return;
    }
    res.writeHead(404).end("not found");
  });
  origin = await listenLoopback(httpsServer, { scheme: "https" });

  const httpServer = http.createServer((req, res) => {
    plainHits += 1;
    if (req.url === "/plain") {
      const payload = Buffer.from("plain-ok", "utf8");
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(payload.length) }).end(payload);
      return;
    }
    res.writeHead(404).end("not found");
  });
  plainOrigin = await listenLoopback(httpServer, { scheme: "http" });
});

after(async () => {
  await Promise.all([origin.close(), plainOrigin.close()]);
  rmSync(certFileDir, { recursive: true, force: true });
  untrust();
});

beforeEach(() => {
  dir = tempDir();
  db = openDatabase(join(dir.path, "ting.db"));
  originHits = 0;
  plainHits = 0;
  bridge = null;
  egress = createEgress();
});

afterEach(async () => {
  if (bridge) await bridge.close();
  await egress.close();
  await Promise.all(proxies.splice(0).map((p) => p.close()));
  db.close();
  dir.remove();
});

function createEgress(options: { allowed?: string[]; answers?: string[] } = {}): Egress {
  return new Egress(db, new SecretStore(db, join(dir.path, "provider.key")), new Set(options.allowed), {
    connectTimeoutMs: 1_500,
    resolve: (_name, _options, callback) =>
      callback(null, (options.answers ?? ["127.0.0.1"]).map((address) => ({ address, family: 4 }))),
  });
}

async function useProxy(proxy: TunnelProxy, credential?: typeof CREDENTIAL): Promise<TunnelProxy> {
  proxies.push(proxy);
  egress.update({
    enabled: true,
    proxyUrl: proxy.url,
    testUrl: "https://www.google.com",
    ...(credential ? { credential } : {}),
  });
  return proxy;
}

const originPort = () => Number(new URL(origin.origin).port);
const plainPort = () => Number(new URL(plainOrigin.origin).port);

test("bridge rejects unauthenticated and wrong-credential CONNECT requests with 407", async () => {
  bridge = await startEgressProxyBridge(egress);
  const noAuth = await rawHttpRequest(
    bridge.host,
    bridge.port,
    `CONNECT origin.example:${originPort()} HTTP/1.1\r\nHost: origin.example:${originPort()}\r\n\r\n`,
  );
  assert.match(noAuth.statusLine, /^HTTP\/1\.1 407\b/);
  assert.match(noAuth.headers, /proxy-authenticate:\s*Basic/i);

  const wrongBasic = Buffer.from("wrong:creds").toString("base64");
  const badAuth = await rawHttpRequest(
    bridge.host,
    bridge.port,
    `CONNECT origin.example:${originPort()} HTTP/1.1\r\nHost: origin.example:${originPort()}\r\nProxy-Authorization: Basic ${wrongBasic}\r\n\r\n`,
  );
  assert.match(badAuth.statusLine, /^HTTP\/1\.1 407\b/);
  assert.equal(originHits, 0);
});

test("bridge tunnels HTTPS through authenticated SOCKS5 proxy without exposing upstream credentials", async () => {
  const socks = await useProxy(await startSocksProxy({ credential: CREDENTIAL, port: originPort() }), CREDENTIAL);
  bridge = await startEgressProxyBridge(egress);

  const bridgeUrl = new URL(bridge.proxyUrl);
  assert.equal(bridgeUrl.hostname, "127.0.0.1");
  assert.notEqual(decodeURIComponent(bridgeUrl.username), CREDENTIAL.username);
  assert.notEqual(decodeURIComponent(bridgeUrl.password), CREDENTIAL.password);

  const res = await httpsGetViaConnectBridge(bridge, "origin.example", originPort(), "/hello");
  assert.deepEqual(res, { status: 200, body: "tunnel-ok" });
  assert.deepEqual(socks.targets, [`origin.example:${originPort()}`]);
  assert.deepEqual(socks.credentials, [`${CREDENTIAL.username}:${CREDENTIAL.password}`]);

  const scrubbed = bridge.scrub(`proxy=${bridge.proxyUrl} user=${bridgeUrl.username} pass=${bridgeUrl.password} leak=socks5h://foo:bar@10.0.0.1:1080`);
  assert.ok(!scrubbed.includes(decodeURIComponent(bridgeUrl.username)));
  assert.ok(!scrubbed.includes(decodeURIComponent(bridgeUrl.password)));
  assert.ok(!scrubbed.includes("foo:bar@"));
});

test("bridge tunnels HTTPS through authenticated HTTPS CONNECT proxy with TLS verification", async () => {
  const connectProxy = await useProxy(
    await startConnectProxy(proxyCert, { credential: CREDENTIAL, port: originPort() }),
    CREDENTIAL,
  );
  bridge = await startEgressProxyBridge(egress);

  const res = await httpsGetViaConnectBridge(bridge, "origin.example", originPort(), "/hello");
  assert.deepEqual(res, { status: 200, body: "tunnel-ok" });
  assert.deepEqual(connectProxy.targets, [`origin.example:${originPort()}`]);
  assert.deepEqual(connectProxy.credentials, [`${CREDENTIAL.username}:${CREDENTIAL.password}`]);

  // Untrusted upstream certificate must still be rejected by client TLS inside the tunnel.
  const badOrigin = await listenLoopback(https.createServer(untrustedCert, (_req, res) => res.end("bad")), { scheme: "https" });
  try {
    const badProxy = await startConnectProxy(proxyCert, { port: Number(new URL(badOrigin.origin).port) });
    proxies.push(badProxy);
    egress.update({ enabled: true, proxyUrl: badProxy.url, credential: null, testUrl: "https://www.google.com" });
    await assert.rejects(
      httpsGetViaConnectBridge(bridge, "pypi.fixture", Number(new URL(badOrigin.origin).port), "/simple/"),
      /self-signed|unable to verify/i,
    );
  } finally {
    await badOrigin.close();
  }
});

test("bridge and openTunnel fail closed with zero direct fallback when proxy is down, refuses, or credential is discarded", async () => {
  const socks = await useProxy(await startSocksProxy({ credential: CREDENTIAL, port: originPort() }), CREDENTIAL);
  bridge = await startEgressProxyBridge(egress);

  // Stop the proxy -> no direct fallback (public name gets 502; literal loopback stays 403).
  await socks.close();
  await assert.rejects(
    httpsGetViaConnectBridge(bridge, "origin.example", originPort(), "/hello"),
    /CONNECT failed: HTTP\/1\.1 502/,
  );
  await assert.rejects(
    httpsGetViaConnectBridge(bridge, "127.0.0.1", originPort(), "/hello"),
    /CONNECT failed: HTTP\/1\.1 403/,
  );
  assert.equal(originHits, 0);

  // Refusing proxy -> no direct fallback.
  const refusing = await startSocksProxy({ behavior: "refuse", port: originPort() });
  proxies.push(refusing);
  egress.update({ enabled: true, proxyUrl: refusing.url, credential: null, testUrl: "https://www.google.com" });
  await assert.rejects(
    egress.openTunnel({ host: "origin.example", port: originPort() }, AbortSignal.timeout(2_000)),
    (err: unknown) => err instanceof EgressError && err.code === "proxy_failed",
  );
  assert.equal(originHits, 0);

  // Discarded credential -> 503 proxy_credential_required, zero direct fallback.
  const liveSocks = await startSocksProxy({ credential: CREDENTIAL, port: originPort() });
  proxies.push(liveSocks);
  egress.update({ enabled: true, proxyUrl: liveSocks.url, credential: CREDENTIAL, testUrl: "https://www.google.com" });
  egress.discardCredential();
  await assert.rejects(
    egress.openTunnel({ host: "origin.example", port: originPort() }, AbortSignal.timeout(2_000)),
    (err: unknown) => err instanceof EgressError && err.code === "proxy_credential_required",
  );
  await assert.rejects(
    httpsGetViaConnectBridge(bridge, "origin.example", originPort(), "/hello"),
    /CONNECT failed: HTTP\/1\.1 503/,
  );
  assert.equal(originHits, 0);
});

test("direct mode blocks private hosts and DNS rebinding to loopback, allows TING_PRIVATE_UPSTREAMS", async () => {
  bridge = await startEgressProxyBridge(egress);

  await assert.rejects(
    httpsGetViaConnectBridge(bridge, "127.0.0.1", originPort(), "/hello"),
    /CONNECT failed: HTTP\/1\.1 403/,
  );
  await assert.rejects(
    httpsGetViaConnectBridge(bridge, "internal.local", originPort(), "/hello"),
    /CONNECT failed: HTTP\/1\.1 403/,
  );
  // DNS resolves origin.example -> 127.0.0.1, so publicLookup blocks it.
  await assert.rejects(
    egress.openTunnel({ host: "origin.example", port: originPort() }, AbortSignal.timeout(2_000)),
    (err: unknown) => err instanceof EgressError && err.code === "upstream_not_allowed",
  );
  assert.equal(originHits, 0);

  // Allowed origin works via direct openTunnel and plain HTTP GET via bridge.
  await egress.close();
  await bridge.close();
  egress = createEgress({ allowed: [origin.origin, plainOrigin.origin] });
  bridge = await startEgressProxyBridge(egress);

  const httpsRes = await httpsGetViaConnectBridge(bridge, "127.0.0.1", originPort(), "/hello");
  assert.deepEqual(httpsRes, { status: 200, body: "tunnel-ok" });
  assert.equal(originHits, 1);

  const bUrl = new URL(bridge.proxyUrl);
  const auth = Buffer.from(`${decodeURIComponent(bUrl.username)}:${decodeURIComponent(bUrl.password)}`).toString("base64");
  const plainRes = await rawHttpRequest(
    bridge.host,
    bridge.port,
    `GET http://127.0.0.1:${plainPort()}/plain HTTP/1.1\r\nHost: 127.0.0.1:${plainPort()}\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(plainRes.statusLine, /^HTTP\/1\.1 200\b/);
  assert.equal(plainRes.body, "plain-ok");
  assert.equal(plainHits, 1);
});

test("fresh python3.12 venv pip installs a synthetic wheel over authenticated SOCKS5 via bridge and fails closed without direct fallback", async () => {
  const venvDir = mkdtempSync(join(tmpdir(), "ting-pip-"));
  try {
    await execFileAsync("/usr/bin/python3.12", ["-m", "venv", venvDir], { timeout: 30_000 });
    const pipBin = join(venvDir, "bin", "pip");
    const pyBin = join(venvDir, "bin", "python");

    const socks = await useProxy(await startSocksProxy({ credential: CREDENTIAL, port: originPort() }), CREDENTIAL);
    bridge = await startEgressProxyBridge(egress);

    const pipEnv = {
      PATH: "/usr/bin:/bin",
      HOME: venvDir,
      TMPDIR: venvDir,
      HTTP_PROXY: bridge.proxyUrl,
      HTTPS_PROXY: bridge.proxyUrl,
      ALL_PROXY: bridge.proxyUrl,
      NO_PROXY: "",
      PIP_CERT: certFilePath,
      PIP_NO_CACHE_DIR: "1",
      PIP_DISABLE_PIP_VERSION_CHECK: "1",
    } as unknown as NodeJS.ProcessEnv;

    const indexUrl = `https://pypi.fixture:${originPort()}/simple`;
    await execFileAsync(
      pipBin,
      ["install", "--no-deps", "--retries", "0", "--timeout", "5", "--index-url", indexUrl, `${PKG_NAME}==${PKG_VERSION}`],
      { env: pipEnv, timeout: 30_000 },
    );

    assert.ok(socks.targets.includes(`pypi.fixture:${originPort()}`));
    assert.ok(socks.credentials.every((c) => c === `${CREDENTIAL.username}:${CREDENTIAL.password}`));

    const { stdout } = await execFileAsync(pyBin, ["-c", `import ${PKG_NAME}; print(${PKG_NAME}.MARKER)`], {
      env: { PATH: "/usr/bin:/bin", HOME: venvDir } as unknown as NodeJS.ProcessEnv,
    });
    assert.equal(stdout.trim(), "from-synthetic-wheel");

    // Now stop SOCKS5 proxy and verify pip fails with ZERO direct connections to origin.
    const hitsBefore = originHits;
    await socks.close();
    await assert.rejects(
      execFileAsync(
        pipBin,
        ["install", "--force-reinstall", "--no-deps", "--retries", "0", "--timeout", "3", "--index-url", indexUrl, `${PKG_NAME}==${PKG_VERSION}`],
        { env: pipEnv, timeout: 20_000 },
      ),
    );
    assert.equal(originHits, hitsBefore);
  } finally {
    rmSync(venvDir, { recursive: true, force: true });
  }
});
