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
  context: ContextSettings;
}

/** The store for the state of conversations. It can be deleted at any time without harm to the configuration. */
export interface ContextSettings {
  /** The file. It is created with the first entry, not before. */
  path: string;
  /** Limit of the encrypted payloads together. The file itself can be larger. */
  maxBytes: number;
  /** How long an entry is kept after its last use. */
  ttlMs: number;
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
    context: {
      path: parsePath("TING_CONTEXT_DB", env.TING_CONTEXT_DB) ?? join(parsePath("TING_CONTEXT_DIR", env.TING_CONTEXT_DIR) ?? dataDir, "context.db"),
      maxBytes: parseWhole("TING_CONTEXT_MAX_MB", env.TING_CONTEXT_MAX_MB ?? "512", 1_048_576) * 1024 * 1024,
      ttlMs: parseWhole("TING_CONTEXT_TTL_DAYS", env.TING_CONTEXT_TTL_DAYS ?? "7", 3_650) * 24 * 60 * 60 * 1000,
    },
  };
}

function parsePath(name: string, value: string | undefined): string | undefined {
  if (value === "") throw new Error(`${name} must not be empty. Leave it out to use the default.`);
  return value === undefined ? undefined : resolve(value);
}

function parseWhole(name: string, value: string, max: number): number {
  if (!/^[1-9]\d{0,8}$/.test(value) || Number(value) > max) throw new Error(`${name} must be a whole number between 1 and ${max}.`);
  return Number(value);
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
