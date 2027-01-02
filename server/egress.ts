import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { connect, isIP, type Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import { SocksClient } from "socks";
import { Agent, buildConnector, Pool, ProxyAgent, type Dispatcher } from "undici";
import { transaction } from "./database.ts";
import { AppError } from "./errors.ts";
import { USER_AGENT } from "./outbound-headers.ts";
import type { SecretStore } from "./secret-store.ts";
import { assertReachable, isPublicAddress, parseProxyUrl, parseUpstreamUrl, publicLookup, requestTarget, type ProxyUrl, type ResolveAll, type UpstreamUrl } from "./upstream-url.ts";
import type { EgressState, EgressTestResult } from "../shared/provider-types.ts";

export const DEFAULT_TEST_URL = "https://www.google.com";
const CONNECT_TIMEOUT_MS = 10_000;
/**
 * Stated on every TLS connection, because Node's defaults can be weakened from
 * outside, for example with NODE_TLS_REJECT_UNAUTHORIZED=0. The trusted
 * authorities remain Node's own, including NODE_EXTRA_CA_CERTS.
 */
const VERIFIED_TLS = { rejectUnauthorized: true, checkServerIdentity, minVersion: "TLSv1.2" } as const;
const DEFAULT_IDLE_MS = 30_000;

export interface EgressRequest {
  url: UpstreamUrl;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Longest wait for response headers and between two body chunks. */
  headersTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface EgressOptions {
  connectTimeoutMs?: number;
  resolve?: ResolveAll;
}

/** A transport failure. The message never contains credentials or addresses. */
export class EgressError extends Error {
  override name = "EgressError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Credential {
  username: string;
  password: string;
}

interface Transport {
  /** Identifies the stored settings this transport was built from. */
  fingerprint: string;
  viaProxy: boolean;
  forPublic: Dispatcher;
  forPrivate: Dispatcher;
}

/**
 * With a promise for the "close" event of each. The property "closed" of a
 * socket is of no use here: Node sets it before the operating system's socket is closed.
 */
type OpenedSockets = Map<Socket, Promise<void>>;

type Row = Record<string, SQLOutputValue>;

/**
 * The only way out of this process. Every provider request, model test and
 * proxy test uses request(), so one setting covers them all. With a proxy
 * enabled nothing is dialed directly, whatever fails.
 *
 * Direct connections go only to addresses that passed publicLookup(), or to
 * origins the operator allowed. A proxy resolves names itself: then only names
 * and literal addresses are checked here, not the address finally reached.
 */
export class Egress {
  private readonly db: DatabaseSync;
  private readonly secrets: SecretStore;
  private readonly privateOrigins: ReadonlySet<string>;
  private readonly options: EgressOptions;
  private transport: Transport | null = null;
  /** For each running request, the sockets that were opened to a SOCKS proxy for it. */
  private readonly opened = new AsyncLocalStorage<OpenedSockets>();
  /** Every connection that this object has opened and that is not closed yet, whatever has become of its request. */
  private readonly live: OpenedSockets = new Map();

  constructor(db: DatabaseSync, secrets: SecretStore, privateOrigins: ReadonlySet<string>, options: EgressOptions = {}) {
    this.db = db;
    this.secrets = secrets;
    this.privateOrigins = privateOrigins;
    this.options = options;
  }

  state(): EgressState {
    const row = this.row();
    let credentialReadable = true;
    try {
      if (row) this.openCredential(row);
    } catch {
      credentialReadable = false;
    }
    return {
      enabled: row?.enabled === 1,
      proxyUrl: row?.proxy_url ? String(row.proxy_url) : null,
      hasCredential: Boolean(row?.credential),
      credentialReadable,
      credentialRequired: row?.credential_required === 1,
      testUrl: row ? String(row.test_url) : DEFAULT_TEST_URL,
    };
  }

  /** An omitted credential is kept, null removes it. */
  update(input: Record<string, unknown>): EgressState {
    const { enabled } = input;
    if (typeof enabled !== "boolean") throw new AppError(400, "invalid_field", '"enabled" must be a boolean.');
    const proxy = input.proxyUrl === null && !enabled ? null : parseProxyUrl(input.proxyUrl);
    const testUrl = parseUpstreamUrl(input.testUrl);
    assertReachable(testUrl, this.privateOrigins);
    const credential = input.credential === undefined ? undefined : parseCredential(input.credential);
    if (credential && !proxy) throw new AppError(422, "invalid_proxy_url", "Enter the proxy address that the credential belongs to.");
    transaction(this.db, () => {
      const row = this.row();
      let sealed = (row?.credential ?? null) as Uint8Array | null;
      if (credential !== undefined) sealed = credential && proxy ? this.secrets.seal(JSON.stringify(credential), context(proxy)) : null;
      else if (sealed && row?.proxy_url !== proxy?.href) {
        throw new AppError(422, "credentials_required", "The proxy address changed. Enter its credential again, or remove it.");
      }
      // Only an explicit credential, or an explicit null, ends the blocked state.
      const required = credential === undefined && row?.credential_required === 1;
      if (required && (enabled || row.proxy_url !== proxy?.href)) throw new AppError(422, "credentials_required", CREDENTIAL_REQUIRED);
      this.db
        .prepare("INSERT OR REPLACE INTO egress (id, enabled, proxy_url, credential, test_url, updated_at, credential_required) VALUES (1, ?, ?, ?, ?, ?, ?)")
        .run(enabled ? 1 : 0, proxy?.href ?? null, sealed, testUrl.href, Date.now(), required ? 1 : 0);
    });
    return this.state();
  }

  /**
   * For a permanently lost key file. The proxy stays configured but blocked:
   * traffic goes neither directly nor to the proxy without its credential,
   * even if the proxy would accept that. update() ends this state.
   */
  discardCredential(): void {
    this.db.prepare("UPDATE egress SET credential = NULL, credential_required = 1, updated_at = ? WHERE credential IS NOT NULL").run(Date.now());
  }

  /** Redirects are returned, never followed. */
  async request({ url, method, headers, body, signal, headersTimeoutMs, idleTimeoutMs }: EgressRequest): Promise<Dispatcher.ResponseData> {
    let viaProxy = false;
    const opened: OpenedSockets = new Map();
    try {
      assertReachable(url, this.privateOrigins);
      const transport = this.currentTransport();
      viaProxy = transport.viaProxy;
      const dispatcher = this.privateOrigins.has(url.origin) ? transport.forPrivate : transport.forPublic;
      // undici connects within the call that sends the request, so the connector sees this map.
      const response = await this.opened.run(opened, () => dispatcher.request({
        ...requestTarget(url),
        method,
        headers,
        body: body ?? null,
        signal,
        headersTimeout: headersTimeoutMs ?? DEFAULT_IDLE_MS,
        bodyTimeout: idleTimeoutMs ?? DEFAULT_IDLE_MS,
      }));
      return response;
    } catch (error) {
      await closed(opened);
      throw toEgressError(error, viaProxy);
    }
  }

  /**
   * Opens a raw TCP stream to target through the configured egress policy.
   * With a proxy enabled nothing is dialed directly; credentials never appear in errors.
   */
  async openTunnel(target: { host: string; port: number }, signal: AbortSignal): Promise<Socket> {
    const host = typeof target.host === "string" ? target.host.trim() : "";
    const port = target.port;
    if (!host || /[\s/?#\\@]/.test(host) || /[\x00-\x1f\x7f]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new EgressError("invalid_upstream_url", "Invalid tunnel destination.");
    }
    if (signal.aborted) throw new EgressError("aborted", ABORTED);

    const privateAllowed = assertTunnelReachable(host, port, this.privateOrigins);
    const row = this.row();
    const timeout = this.connectTimeout;

    if (row?.enabled === 1) {
      if (row.credential_required === 1) throw new EgressError("proxy_credential_required", CREDENTIAL_REQUIRED);
      let proxy: ProxyUrl;
      let credential: Credential | null;
      try {
        proxy = parseProxyUrl(row.proxy_url);
        credential = this.openCredential(row);
      } catch (error) {
        throw toEgressError(error, true);
      }
      if (proxy.kind === "socks5") {
        return await this.openSocksTunnel(proxy, credential, host, port, timeout, signal);
      }
      return await this.openConnectTunnel(proxy, credential, host, port, timeout, signal);
    }

    const socket = privateAllowed
      ? connect({ host, port })
      : connect({ host, port, lookup: publicLookup(this.options.resolve) });
    void this.track(socket);
    try {
      await waitForSocketEvent(socket, "connect", timeout, signal, false);
      return socket.setNoDelay(true);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  private async openSocksTunnel(
    proxy: ProxyUrl,
    credential: Credential | null,
    host: string,
    port: number,
    timeout: number,
    signal: AbortSignal,
  ): Promise<Socket> {
    const socket = connect({ host: proxy.hostname, port: proxy.port });
    void this.track(socket);
    const onAbort = () => socket.destroy(new EgressError("aborted", ABORTED));
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => socket.destroy(new EgressError("connect_timeout", "The connection could not be established in time.")), timeout);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
        socket.once("close", () => reject(new EgressError("proxy_failed", PROXY_FAILED)));
      });
      await SocksClient.createConnection({
        command: "connect",
        proxy: {
          host: proxy.hostname,
          port: proxy.port,
          type: 5,
          ...(credential ? { userId: credential.username, password: credential.password } : {}),
        },
        destination: { host, port },
        timeout,
        existing_socket: socket,
      });
      if (signal.aborted) throw new EgressError("aborted", ABORTED);
      return socket.setNoDelay(true);
    } catch {
      socket.destroy();
      if (signal.aborted) throw new EgressError("aborted", ABORTED);
      // Never forward the raw error object: it may carry the proxy credential.
      throw new EgressError("proxy_failed", PROXY_FAILED);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async openConnectTunnel(
    proxy: ProxyUrl,
    credential: Credential | null,
    host: string,
    port: number,
    timeout: number,
    signal: AbortSignal,
  ): Promise<Socket> {
    const socket = tlsConnect({
      host: proxy.hostname,
      port: proxy.port,
      ...VERIFIED_TLS,
      ...(isIP(proxy.hostname) ? {} : { servername: proxy.hostname }),
    });
    void this.track(socket);
    const onAbort = () => socket.destroy(new EgressError("aborted", ABORTED));
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => socket.destroy(new EgressError("connect_timeout", "The connection could not be established in time.")), timeout);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", resolve);
        socket.once("error", reject);
        socket.once("close", () => reject(new EgressError("proxy_failed", PROXY_FAILED)));
      });
      if (signal.aborted) throw new EgressError("aborted", ABORTED);
      const authority = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (credential) {
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      const header = await readConnectResponse(socket);
      const statusLine = header.slice(0, header.indexOf("\r\n") === -1 ? header.length : header.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01] 200(?:\s|$)/.test(statusLine)) {
        throw new EgressError("proxy_failed", PROXY_FAILED);
      }
      if (signal.aborted) throw new EgressError("aborted", ABORTED);
      return socket.setNoDelay(true);
    } catch (error) {
      socket.destroy();
      if (signal.aborted) throw new EgressError("aborted", ABORTED);
      throw toEgressError(error, true);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Requests the configured test URL without any provider or client data. */
  async probe(signal: AbortSignal): Promise<EgressTestResult> {
    const { enabled, testUrl } = this.state();
    const started = performance.now();
    const result = (status: number | null, error: string | null): EgressTestResult => ({
      via: enabled ? "proxy" : "direct",
      status,
      durationMs: Math.round(performance.now() - started),
      error,
    });
    try {
      const response = await this.request({
        url: parseUpstreamUrl(testUrl),
        method: "GET",
        headers: { accept: "*/*", "user-agent": USER_AGENT, "accept-encoding": "identity" },
        signal,
      });
      response.body.on("error", () => undefined).destroy();
      return result(response.statusCode, null);
    } catch (error) {
      if (error instanceof EgressError) return result(null, error.message);
      throw error;
    }
  }

  /**
   * Has the same settings and rules, but shares no connection with this object
   * or its requests. For work that has to leave nothing behind: close() ends it.
   */
  separate(): Egress {
    return new Egress(this.db, this.secrets, this.privateOrigins, this.options);
  }

  /**
   * Ends all requests, and waits until every connection is closed. undici alone
   * would leave some: a CONNECT that waits for its proxy, or for the TLS
   * handshake behind it, goes on without the request that it was made for.
   */
  async close(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    const destroyed = transport ? [transport.forPublic.destroy(), transport.forPrivate.destroy()] : [];
    // The error reaches the connectors, which then stop their timers.
    for (const socket of this.live.keys()) socket.destroy(new EgressError("aborted", ABORTED));
    await Promise.all([...destroyed, ...this.live.values()]);
  }

  private dialed(dial: buildConnector.connector, target: buildConnector.Options, callback: buildConnector.Callback): Socket {
    // undici's own connectors return the socket at once, which its type does not say. Its clients use it to cancel.
    const socket = dial(target, callback) as unknown as Socket;
    void this.track(socket);
    return socket;
  }

  /** Remembers a new connection until it is closed. Returns the promise for that. */
  private track(socket: Socket): Promise<void> {
    const closing = new Promise<void>((resolve) => {
      socket.once("close", () => {
        this.live.delete(socket);
        resolve();
      });
    });
    this.live.set(socket, closing);
    return closing;
  }

  private currentTransport(): Transport {
    // Read per request, so CLI changes and restores apply to a running server.
    const row = this.row();
    if (row?.enabled === 1 && row.credential_required === 1) throw new AppError(503, "proxy_credential_required", CREDENTIAL_REQUIRED);
    const fingerprint = row ? JSON.stringify([row.enabled, row.proxy_url, row.credential && Buffer.from(row.credential as Uint8Array).toString("hex")]) : "";
    if (row?.enabled === 1) this.openCredential(row);
    if (this.transport?.fingerprint === fingerprint) return this.transport;

    const next = row?.enabled === 1 ? this.proxied(fingerprint, parseProxyUrl(row.proxy_url), this.openCredential(row)) : this.direct(fingerprint);
    const previous = this.transport;
    this.transport = next;
    // Closing waits for requests that are still running.
    if (previous) void Promise.all([previous.forPublic.close(), previous.forPrivate.close()]).catch(() => undefined);
    return next;
  }

  private direct(fingerprint: string): Transport {
    const settings = { ...VERIFIED_TLS, timeout: this.connectTimeout, allowH2: false };
    // As undici does it by itself, with one connector for each origin, but every connection is remembered.
    const agent = (extra: buildConnector.BuildOptions) =>
      new Agent({
        allowH2: false,
        factory: (origin, options) => {
          const dial = buildConnector({ ...settings, ...extra });
          return new Pool(origin, { ...options, connect: (target, callback) => this.dialed(dial, target, callback) });
        },
      });
    return { fingerprint, viaProxy: false, forPublic: agent({ lookup: publicLookup(this.options.resolve) }), forPrivate: agent({}) };
  }

  private proxied(fingerprint: string, proxy: ProxyUrl, credential: Credential | null): Transport {
    const agent = proxy.kind === "socks5" ? this.socksAgent(proxy, credential) : this.connectAgent(proxy, credential);
    return { fingerprint, viaProxy: true, forPublic: agent, forPrivate: agent };
  }

  /**
   * Host names are sent to the proxy unresolved. The socket is opened here and
   * returned at once, before the handshake: undici then destroys it when the
   * request is aborted, unless another request can use the connection.
   */
  private socksAgent(proxy: ProxyUrl, credential: Credential | null): Dispatcher {
    const timeout = this.connectTimeout;
    const secure = buildConnector({ ...VERIFIED_TLS, timeout, allowH2: false });
    return new Agent({
      allowH2: false,
      connect: (options, callback): Socket => {
        const port = Number(options.port || (options.protocol === "https:" ? 443 : 80));
        const socket = connect({ host: proxy.hostname, port: proxy.port });
        const closing = this.track(socket);
        this.opened.getStore()?.set(socket, closing);
        const timer = setTimeout(() => socket.destroy(), timeout);
        const tunnel = new Promise<void>((resolve, reject) => {
          // Every error is followed by "close".
          socket.on("error", () => undefined).once("close", reject).once("connect", resolve);
        }).then(() =>
          SocksClient.createConnection({
            command: "connect",
            proxy: { host: proxy.hostname, port: proxy.port, type: 5, ...(credential ? { userId: credential.username, password: credential.password } : {}) },
            destination: { host: options.hostname, port },
            timeout,
            existing_socket: socket,
          }),
        );
        tunnel.finally(() => clearTimeout(timer)).then(
          () => {
            if (options.protocol === "https:") secure({ ...options, httpSocket: socket }, callback);
            else callback(null, socket.setNoDelay(true));
          },
          () => {
            socket.destroy();
            // The original error object carries the proxy password.
            callback(new EgressError("proxy_failed", PROXY_FAILED), null);
          },
        );
        return socket;
      },
    });
  }

  private connectAgent(proxy: ProxyUrl, credential: Credential | null): Dispatcher {
    const timeout = this.connectTimeout;
    const token = credential && `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
    return new ProxyAgent({
      uri: proxy.href,
      ...(token ? { token } : {}),
      proxyTunnel: true,
      allowH2: false,
      connectTimeout: timeout,
      proxyTls: { ...VERIFIED_TLS, timeout, allowH2: false },
      requestTls: { ...VERIFIED_TLS, timeout, allowH2: false },
      clientFactory: (origin, options) => {
        const { connect } = options as { connect: buildConnector.connector };
        // undici names the proxy in SNI even when it is an IP address, which TLS does not allow and
        // newer Node versions refuse. Without a name, the certificate is verified for the address.
        const dial: buildConnector.connector = (target, callback) => {
          const { servername, ...rest } = target;
          this.dialed(connect, isIP(proxy.hostname) || servername === undefined ? rest : target, callback);
        };
        return new Pool(origin, { ...options, connect: dial, headersTimeout: timeout });
      },
    });
  }

  private get connectTimeout(): number {
    return this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  }

  private row(): Row | undefined {
    return this.db.prepare("SELECT * FROM egress WHERE id = 1").get();
  }

  private openCredential(row: Row): Credential | null {
    if (row.credential === null) return null;
    return JSON.parse(this.secrets.open(row.credential as Uint8Array, context(parseProxyUrl(row.proxy_url)))) as Credential;
  }
}

/**
 * Waits until the sockets of a failed request are closed, so that nothing of it
 * is left when another request starts. One that is not being closed now serves
 * another request, or is idle after a completed handshake.
 */
async function closed(sockets: OpenedSockets): Promise<void> {
  if (sockets.size === 0) return;
  // undici decides about an unused connection in a microtask after the abort.
  await nextTurn();
  await Promise.all([...sockets].map(([socket, closing]) => (socket.destroyed ? closing : undefined)));
}

function context(proxy: ProxyUrl): string {
  return `egress|${proxy.href}`;
}

function assertTunnelReachable(host: string, port: number, privateOrigins: ReadonlySet<string>): boolean {
  const originHost = isIP(host) === 6 ? `[${host}]` : host.toLowerCase();
  const httpsOrigin = port === 443 ? `https://${originHost}` : `https://${originHost}:${port}`;
  const httpOrigin = port === 80 ? `http://${originHost}` : `http://${originHost}:${port}`;
  if (privateOrigins.has(httpsOrigin) || privateOrigins.has(httpOrigin)) return true;
  const internal = isIP(host)
    ? !isPublicAddress(host)
    : !host.includes(".") || /\.(?:localhost|local|internal|)$/.test(host.toLowerCase());
  if (internal) {
    throw new EgressError("upstream_not_allowed", "This address is not public. The server operator can allow its exact origin in TING_PRIVATE_UPSTREAMS.");
  }
  return false;
}

async function waitForSocketEvent(
  socket: Socket,
  event: "connect",
  timeout: number,
  signal: AbortSignal,
  viaProxy: boolean,
): Promise<void> {
  const onAbort = () => socket.destroy(new EgressError("aborted", ABORTED));
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => socket.destroy(new EgressError("connect_timeout", "The connection could not be established in time.")), timeout);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once(event, resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new EgressError(viaProxy ? "proxy_failed" : "connect_failed", viaProxy ? PROXY_FAILED : "The connection was refused or the host is unreachable.")));
    });
  } catch (error) {
    if (signal.aborted) throw new EgressError("aborted", ABORTED);
    throw toEgressError(error, viaProxy);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

async function readConnectResponse(socket: Socket): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new EgressError("proxy_failed", PROXY_FAILED));
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end >= 0) {
        cleanup();
        const header = buffer.subarray(0, end).toString("latin1");
        const remainder = buffer.subarray(end + 4);
        if (remainder.length > 0) socket.unshift(remainder);
        resolve(header);
        return;
      }
      if (buffer.length > MAX_CONNECT_HEADER_BYTES) {
        cleanup();
        reject(new EgressError("proxy_failed", PROXY_FAILED));
      }
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function parseCredential(input: unknown): Credential | null {
  if (input === null) return null;
  const { username, password } = (typeof input === "object" ? input : {}) as Record<string, unknown>;
  // 255 bytes is the SOCKS5 limit; a colon would be ambiguous in Basic authentication.
  const valid = (value: unknown): value is string => typeof value === "string" && /^[\x20-\x7e]{1,255}$/.test(value);
  if (!valid(username) || !valid(password) || username.includes(":")) {
    throw new AppError(422, "invalid_credential", "Enter a proxy user name without a colon and a password, each with 1 to 255 printable ASCII characters.");
  }
  return { username, password };
}

const CREDENTIAL_REQUIRED = "The credential of the proxy was discarded, so requests are blocked. Enter it again, or state that the proxy needs none.";
const ABORTED = "The request was canceled.";
const PROXY_FAILED = "The proxy could not be reached, refused its credential, or refused the connection.";

const FAILURES: [pattern: RegExp, code: string, message: string][] = [
  [/^UND_ERR_PRX_TLS$|^ERR_(?:TLS|SSL)|CERT|SELF_SIGNED|^UNABLE_TO|^EPROTO$/, "tls_failed", "The TLS certificate or handshake of the server or proxy was not accepted."],
  [/^UND_ERR_CONNECT_TIMEOUT$|^ETIMEDOUT$/, "connect_timeout", "The connection could not be established in time."],
  [/^UND_ERR_(?:HEADERS|BODY)_TIMEOUT$/, "timeout", "The server did not answer in time."],
  [/^ENOTFOUND$|^EAI_/, "dns_failed", "The host name could not be resolved."],
  [/^ECONNREFUSED$|^EHOSTUNREACH$|^ENETUNREACH$/, "connect_failed", "The connection was refused or the host is unreachable."],
];

/** Also used for errors that a response body raises after the headers arrived. */
export function toEgressError(error: unknown, viaProxy = false): EgressError {
  if (error instanceof EgressError) return error;
  if (error instanceof AppError) return new EgressError(error.code, error.message);
  const { name, code, message } = error as { name?: string; code?: unknown; message?: string };
  // undici reports a refused CONNECT as an "AbortError".
  if (/^Proxy response/.test(message ?? "")) return new EgressError("proxy_failed", PROXY_FAILED);
  if (name === "TimeoutError") return new EgressError("timeout", "The server did not answer in time.");
  if (name === "AbortError") return new EgressError("aborted", ABORTED);
  const reason = typeof code === "string" ? code : "";
  const known = FAILURES.find(([pattern]) => pattern.test(reason));
  // Only the proxy itself is dialed when one is enabled.
  const proxyProblem = reason === "UND_ERR_PRX_CONN" || ["dns_failed", "connect_failed"].includes(known?.[1] ?? "");
  if (viaProxy && proxyProblem) return new EgressError("proxy_failed", PROXY_FAILED);
  return known ? new EgressError(known[1], known[2]) : new EgressError("connection_failed", "The connection to the server failed or ended early.");
}
