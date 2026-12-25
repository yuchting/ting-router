import { isIP } from "node:net";
import { join, resolve } from "node:path";

export interface Config {
  host: string;
  port: number;
  /** Loopback-only listener for a TLS reverse proxy; null when unused. */
  tlsProxyPort: number | null;
  dataDir: string;
  /** Directory of history.db. On a file system of its own, usage and logs cannot use up the space of the main database. */
  historyDir: string;
  /** Encrypts provider and proxy credentials. Not part of backups. */
  keyFile: string;
  /** Exact origins that may use plain HTTP or a non-public address. */
  privateUpstreams: ReadonlySet<string>;
}

const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = env.TING_HOST ?? "127.0.0.1";
  if (isIP(host) === 0 && !HOSTNAME.test(host)) {
    throw new Error("TING_HOST must be an IP address (IPv6 without brackets, for example ::) or a host name.");
  }
  const port = parsePort("TING_PORT", env.TING_PORT ?? "9175");
  const tlsProxyPort = env.TING_TLS_PROXY_PORT === undefined ? null : parsePort("TING_TLS_PROXY_PORT", env.TING_TLS_PROXY_PORT);
  if (tlsProxyPort === port) throw new Error("TING_TLS_PROXY_PORT must differ from TING_PORT.");
  const dataDir = resolve(env.TING_DATA_DIR ?? "data");
  return {
    host,
    port,
    tlsProxyPort,
    dataDir,
    historyDir: resolve(env.TING_HISTORY_DIR ?? dataDir),
    keyFile: resolve(env.TING_KEY_FILE ?? join(dataDir, "provider.key")),
    privateUpstreams: parseOrigins("TING_PRIVATE_UPSTREAMS", env.TING_PRIVATE_UPSTREAMS ?? ""),
  };
}

function parseOrigins(name: string, value: string): ReadonlySet<string> {
  const origins = value.split(",").map((part) => part.trim()).filter((part) => part !== "");
  for (const origin of origins) {
    if (!/^https?:/.test(origin) || !URL.canParse(origin) || new URL(origin).origin !== origin) {
      throw new Error(`${name} must be a comma-separated list of exact origins such as http://127.0.0.1:11434.`);
    }
  }
  return new Set(origins);
}

function parsePort(name: string, value: string): number {
  const port = Number(value);
  if (!/^\d{1,5}$/.test(value) || port < 1 || port > 65_535) throw new Error(`${name} must be an integer between 1 and 65535.`);
  return port;
}
