import { once } from "node:events";
import type { RequestContext } from "../../server/http-boundary.ts";

export interface FixtureState {
  aborted: number;
  authorize(secret: string): boolean;
}

/** Synthetic endpoints. Only tests pass this to the server factory. */
export function createFixtureRoutes(state: FixtureState) {
  return async ({ req, res, path, search }: RequestContext): Promise<boolean> => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const readBody = async () => {
      let text = "";
      for await (const chunk of req.setEncoding("utf8")) text += chunk;
      return text;
    };
    // Anthropic clients send either header depending on SDK version.
    const secret = String(req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const events = (lines: string[]) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for (const line of lines) res.write(line);
      res.end();
    };

    if (path === "/fixture/echo") {
      json(200, { method: req.method, search, body: await readBody(), type: req.headers["content-type"] ?? null });
      return true;
    }
    if (path === "/fixture/slow-stream") {
      res.on("close", () => {
        if (!res.writableFinished) state.aborted += 1;
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      await once(res, "close");
      return true;
    }
    if (path === "/v1/chat/completions" && req.method === "POST") {
      if (!state.authorize(secret)) {
        json(401, { error: { message: "invalid key" } });
        return true;
      }
      const body = JSON.parse(await readBody()) as { model: string };
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      events([chunk({ role: "assistant", content: "Hel" }, null), chunk({ content: "lo" }, null), chunk({}, "stop"), "data: [DONE]\n\n"]);
      return true;
    }
    if (path === "/v1/messages" && req.method === "POST") {
      if (!state.authorize(secret)) {
        json(401, { type: "error", error: { type: "authentication_error", message: "invalid key" } });
        return true;
      }
      const body = JSON.parse(await readBody()) as { model: string };
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      events([
        event("message_start", { message: { id: "m1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hel" } }),
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "lo" } }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
        event("message_stop", {}),
      ]);
      return true;
    }
    return false;
  };
}
