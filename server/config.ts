import { isIP } from "node:net";
import { resolve } from "node:path";

export interface Config {
  host: string;
  port: number;
  /** Loopback-only listener for a TLS reverse proxy; null when unused. */
  tlsProxyPort: number | null;
  dataDir: string;
}

const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = env.TING_HOST ?? "0.0.0.0";
  if (isIP(host) === 0 && !HOSTNAME.test(host)) {
    throw new Error("TING_HOST must be an IP address (IPv6 without brackets, for example ::) or a host name.");
  }
  const port = parsePort("TING_PORT", env.TING_PORT ?? "9175");
  const tlsProxyPort = env.TING_TLS_PROXY_PORT === undefined ? null : parsePort("TING_TLS_PROXY_PORT", env.TING_TLS_PROXY_PORT);
  if (tlsProxyPort === port) throw new Error("TING_TLS_PROXY_PORT must differ from TING_PORT.");
  return { host, port, tlsProxyPort, dataDir: resolve(env.TING_DATA_DIR ?? "data") };
}

function parsePort(name: string, value: string): number {
  const port = Number(value);
  if (!/^\d{1,5}$/.test(value) || port < 1 || port > 65_535) throw new Error(`${name} must be an integer between 1 and 65535.`);
  return port;
}
