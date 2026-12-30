import { execFileSync } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import https from "node:https";
import net, { type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { tempDir } from "./temp.ts";

export interface Certificate {
  key: string;
  cert: string;
}

/** A self-signed certificate for the given names, valid for one day. */
export function createCertificate(...names: string[]): Certificate {
  const dir = tempDir();
  try {
    const [key, cert] = [join(dir.path, "key.pem"), join(dir.path, "cert.pem")];
    const san = names.map((name) => (net.isIP(name) ? `IP:${name}` : `DNS:${name}`)).join(",");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=fixture", "-addext", `subjectAltName=${san}`, "-keyout", key, "-out", cert],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    dir.remove();
  }
}

/** Trusts fixtures the way an operator would trust a private CA. Verification stays on. */
export function trust(...certificates: Certificate[]): () => void {
  const before = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...before, ...certificates.map(({ cert }) => cert)]);
  return () => tls.setDefaultCACertificates(before);
}

export interface ProxyLog {
  /** Targets exactly as the client named them, for example "origin.example:443". */
  targets: string[];
  /** Credentials presented to the proxy. */
  credentials: string[];
  connections: number;
}

export interface TunnelProxy extends ProxyLog {
  url: string;
  close(): Promise<void>;
}

type Behavior = "normal" | "refuse" | "silent" | "mute";

interface TunnelOptions {
  credential?: { username: string; password: string };
  /**
   * Accepts the connection but refuses or ignores every target. "mute" does not
   * even answer the first message of SOCKS5. A function chooses per connection, from 1.
   */
  behavior?: Behavior | ((connection: number) => Behavior);
  /** Called when this proxy has received a message that it will not answer. */
  onSilence?: () => void;
  /** Every target leads to this local port, whatever the client has named. */
  port?: number;
}

/** Every host name resolves to loopback here, as a remote proxy resolves names on its own. */
function dial(host: string, port: number): Socket {
  return net.connect(port, net.isIP(host) ? host : "127.0.0.1");
}

function pipe(client: Socket | import("node:stream").Duplex, upstream: Socket): void {
  client.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
  upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
  client.pipe(upstream).pipe(client);
}

async function listen(server: net.Server, scheme: string, log: ProxyLog): Promise<TunnelProxy> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    log.connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(log, {
    url: `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  });
}

/** An HTTPS forward proxy that supports CONNECT only. */
export function startConnectProxy(certificate: Certificate, { credential, behavior = "normal", port: fixed }: TunnelOptions = {}): Promise<TunnelProxy> {
  const log: ProxyLog = { targets: [], credentials: [], connections: 0 };
  const server = https.createServer(certificate, (_req, res) => res.writeHead(405).end());
  server.on("tlsClientError", () => undefined);
  server.on("connect", (req, socket) => {
    socket.on("error", () => undefined);
    const presented = req.headers["proxy-authorization"];
    if (presented) log.credentials.push(Buffer.from(presented.replace("Basic ", ""), "base64").toString());
    if (credential && log.credentials.at(-1) !== `${credential.username}:${credential.password}`) {
      return void socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    }
    log.targets.push(req.url ?? "");
    if (behavior === "silent") return;
    if (behavior === "refuse") return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const { hostname, port } = new URL(`http://${req.url}`);
    const upstream = dial(fixed ? "127.0.0.1" : hostname.replace(/^\[|\]$/g, ""), fixed ?? Number(port || 80));
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      pipe(socket, upstream);
    });
    upstream.once("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });
  return listen(server, "https", log);
}

/** A minimal SOCKS5 server (RFC 1928 and 1929) for tests. */
export function startSocksProxy({ credential, behavior: choose = "normal", onSilence, port: fixed }: TunnelOptions = {}): Promise<TunnelProxy> {
  const log: ProxyLog = { targets: [], credentials: [], connections: 0 };
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted += 1;
    let buffer = Buffer.alloc(0);
    let step: "greeting" | "auth" | "request" = "greeting";
    const behavior = typeof choose === "function" ? choose(accepted) : choose;
    const onData = (chunk: Buffer) => {
      if (behavior === "mute") return onSilence?.();
      buffer = Buffer.concat([buffer, chunk]);
      if (step === "greeting" && buffer.length >= 2 && buffer.length >= 2 + buffer[1]!) {
        const methods = [...buffer.subarray(2, 2 + buffer[1]!)];
        buffer = buffer.subarray(2 + buffer[1]!);
        const method = credential ? 2 : 0;
        if (!methods.includes(method)) return void socket.end(Buffer.from([5, 0xff]));
        step = credential ? "auth" : "request";
        socket.write(Buffer.from([5, method]));
      }
      if (step === "auth" && buffer.length >= 2 && buffer.length >= 3 + buffer[1]!) {
        const userEnd = 2 + buffer[1]!;
        const passEnd = userEnd + 1 + buffer[userEnd]!;
        if (buffer.length < passEnd) return;
        const presented = `${buffer.subarray(2, userEnd)}:${buffer.subarray(userEnd + 1, passEnd)}`;
        log.credentials.push(presented);
        buffer = buffer.subarray(passEnd);
        if (presented !== `${credential!.username}:${credential!.password}`) return void socket.end(Buffer.from([1, 1]));
        step = "request";
        socket.write(Buffer.from([1, 0]));
      }
      if (step !== "request" || buffer.length < 5) return;
      const type = buffer[3]!;
      const hostEnd = type === 1 ? 8 : type === 4 ? 20 : 5 + buffer[4]!;
      if (buffer.length < hostEnd + 2) return;
      const host = type === 3 ? buffer.toString("latin1", 5, hostEnd) : type === 1 ? [...buffer.subarray(4, 8)].join(".") : "::1";
      const port = buffer.readUInt16BE(hostEnd);
      log.targets.push(`${host}:${port}`);
      socket.off("data", onData);
      const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
      if (behavior === "silent") return onSilence?.();
      if (behavior === "refuse") return void socket.end(reply(2));
      const upstream = dial(fixed ? "127.0.0.1" : host, fixed ?? port);
      upstream.once("connect", () => {
        socket.write(reply(0));
        pipe(socket, upstream);
      });
      upstream.once("error", () => socket.end(reply(5)));
    };
    socket.on("data", onData);
  });
  return listen(server, "socks5", log);
}

export interface WatchedSocket {
  /** Whether its "close" event has occurred. The property of the socket is set earlier. */
  closed: boolean;
  /** For each socket that was opened before this one: whether it was completely closed at that moment. */
  earlierClosed: boolean[];
}

/** Records the sockets that this process opens to a port, in order, until stop() is called. */
export function watchSockets(port: number): { sockets: WatchedSocket[]; stop(): void } {
  const sockets: WatchedSocket[] = [];
  const onSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    const entry = { closed: false, earlierClosed: sockets.map(({ closed }) => closed) };
    socket.once("close", () => (entry.closed = true));
    socket.once("connect", () => void (socket.remotePort === port && sockets.push(entry)));
  };
  diagnostics.subscribe("net.client.socket", onSocket);
  return { sockets, stop: () => void diagnostics.unsubscribe("net.client.socket", onSocket) };
}
