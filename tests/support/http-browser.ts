import http from "node:http";
import https from "node:https";
import { PASSWORD } from "./ting.ts";

export interface Answer { status: number; location: string | undefined; cookies: string[]; text: string; json: any }

/** Like a browser at `opened`, whose connection ends at `target`. Unlike fetch(), it sends any Host. */
export class Browser {
  cookie = "";
  readonly target: string;
  readonly opened: URL;
  readonly ca: string | undefined;

  constructor(target: string, opened: string, ca?: string) {
    this.target = target;
    this.opened = new URL(opened);
    this.ca = ca;
  }

  send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const url = new URL(this.target);
    const mount = this.opened.pathname.replace(/\/$/, "");
    return new Promise((resolve, reject) => {
      const options = {
        method, path: mount + path, ...(this.ca ? { ca: this.ca } : {}),
        headers: {
          host: this.opened.host, ...(method === "GET" ? {} : { origin: this.opened.origin }), ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.cookie ? { cookie: this.cookie } : {}), ...headers,
        },
      };
      const req = (url.protocol === "https:" ? https : http).request(url, options, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
          const cookies = res.headers["set-cookie"] ?? [];
          const live = cookies.find((cookie) => !cookie.includes("Max-Age=0"));
          if (live) this.cookie = live.split(";")[0]!;
          resolve({ status: res.statusCode!, location: res.headers.location, cookies, text, json: text.startsWith("{") ? JSON.parse(text) : null });
        });
      });
      req.on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  login = (headers?: Record<string, string>, password = PASSWORD) => this.send("POST", "/api/login", { password }, headers);
}

/** "ok", or the error code of the answer. */
export const code = ({ status, json }: Answer) => (status === 200 ? "ok" : json.error.code);
