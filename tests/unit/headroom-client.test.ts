import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  extractCcrMarkerHashes,
  HeadroomClient,
  HeadroomClientError,
} from "../../server/sidecars/headroom-client.ts";

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

let sockDir: string;
let socketPath: string;
let server: http.Server | null = null;
let recorded: RecordedRequest[] = [];
let handler: (req: IncomingMessage, body: string, res: ServerResponse) => void;

async function startFakeUds(): Promise<void> {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      recorded.push({ method: req.method ?? "", url: req.url ?? "", body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(socketPath, () => {
      server!.off("error", reject);
      resolve();
    });
  });
}

beforeEach(() => {
  sockDir = mkdtempSync(join(tmpdir(), "ting-hrc-"));
  socketPath = join(sockDir, "h.sock");
  recorded = [];
  server = null;
  handler = (_req, _body, res) => res.writeHead(404).end();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  rmSync(sockDir, { recursive: true, force: true });
});

function errorCode(expected: HeadroomClientError["code"], statusCode?: number) {
  return (err: unknown) =>
    err instanceof HeadroomClientError &&
    err.code === expected &&
    (statusCode === undefined || err.statusCode === statusCode);
}

test("extractCcrMarkerHashes parses all Headroom marker formats and deduplicates", () => {
  const hashes = extractCcrMarkerHashes([
    {
      role: "user",
      content: [
        { type: "tool_result", content: "[50 items compressed to 5. Retrieve more: hash=abc_123-def]" },
        { type: "text", text: "see <<ccr:deadbeef01234567,json,999>> and <<ccr:abc_123-def>>" },
        { type: "text", text: "stale [Read content stale: Retrieve original: hash=0123456789abcdef]" },
        { type: "text", text: "legacy [99 lines compressed. hash=abcdef0123456789abcdef01]" },
      ],
    },
    { role: "tool", content: "Retrieve more: hash=feedface99\n<<ccr:deadbeef01234567 bytes=999>>" },
  ]);
  assert.deepEqual(
    hashes.sort(),
    ["0123456789abcdef", "abc_123-def", "abcdef0123456789abcdef01", "deadbeef01234567", "feedface99"],
  );
});

test("livez reports ok on 200, http_error on non-200, and connection_failed when socket is absent", async () => {
  const client = new HeadroomClient({ socketPath, defaultTimeoutMs: 2_000 });
  await assert.rejects(client.livez(), errorCode("connection_failed"));

  handler = (req, _body, res) => {
    if (req.url === "/livez") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "alive" }));
      return;
    }
    res.writeHead(503).end();
  };
  await startFakeUds();
  const ok = await client.livez();
  assert.equal(ok.ok, true);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body, { status: "alive" });

  handler = (_req, _body, res) => res.writeHead(503).end("unhealthy");
  await assert.rejects(client.livez(), errorCode("http_error", 503));
});

test("compress validates model, mode, frozen_message_count, and forbids gateway.can_redrive before contacting socket", async () => {
  await startFakeUds();
  const client = new HeadroomClient({ socketPath });

  await assert.rejects(
    client.compress({ messages: [], config: { mode: "ccr" } } as never),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "   ", messages: [], config: { mode: "ccr" } }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [], config: {} as never }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [], config: { mode: "default" as never } }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [], config: { mode: "unknown" as never } }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [], config: { mode: "ccr", frozen_message_count: -1 } }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [], config: { mode: "ccr", frozen_message_count: 1.5 } }),
    errorCode("invalid_request"),
  );
  await assert.rejects(
    client.compress({
      model: "gpt-4o",
      messages: [],
      config: { mode: "ccr" },
      gateway: { can_redrive: true as never },
    }),
    errorCode("invalid_request"),
  );
  assert.equal(recorded.length, 0);
});

test("compress supports ccr, lossless, and lossy_inline and unions ccr_hashes with parsed markers", async () => {
  handler = (_req, body, res) => {
    const parsed = JSON.parse(body) as { config: { mode: string } };
    const mode = parsed.config.mode;
    const response =
      mode === "ccr"
        ? {
            messages: [
              { role: "tool", content: "[50 items -> 5. Retrieve more: hash=hash_from_marker]" },
              { role: "user", content: "<<ccr:hash_from_ccr_tag>>" },
            ],
            ccr_hashes: ["hash_from_list"],
            tokens_before: 1000,
            tokens_after: 200,
            savings_percent: 80,
            transforms_applied: ["smart_crusher"],
          }
        : {
            messages: [{ role: "tool", content: `compressed-${mode}` }],
            ccr_hashes: [],
            tokens_before: 500,
            tokens_after: 400,
            savings_percent: 20,
            transforms_applied: [mode],
          };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
  };
  await startFakeUds();
  const client = new HeadroomClient({ socketPath });

  const ccr = await client.compress({
    messages: [{ role: "tool", content: "large" }],
    model: "claude-sonnet-4-6",
    config: { mode: "ccr", frozen_message_count: 2 },
  });
  assert.deepEqual(ccr.reportedCcrHashes, ["hash_from_list"]);
  assert.deepEqual(ccr.markerCcrHashes.sort(), ["hash_from_ccr_tag", "hash_from_marker"]);
  assert.deepEqual(ccr.ccrHashes.sort(), ["hash_from_ccr_tag", "hash_from_list", "hash_from_marker"]);
  assert.equal(ccr.tokensBefore, 1000);
  assert.equal(ccr.tokensAfter, 200);
  assert.equal(ccr.savingsPercent, 80);
  assert.deepEqual(ccr.transformsApplied, ["smart_crusher"]);
  const sent = JSON.parse(recorded[0]!.body) as { config: { mode: string; frozen_message_count: number } };
  assert.equal(sent.config.mode, "ccr");
  assert.equal(sent.config.frozen_message_count, 2);

  const lossless = await client.compress({ model: "gpt-4o", messages: [{ role: "tool", content: "x" }], config: { mode: "lossless" } });
  assert.deepEqual(lossless.ccrHashes, []);
  const lossy = await client.compress({ model: "gpt-4o", messages: [{ role: "tool", content: "x" }], config: { mode: "lossy_inline" } });
  assert.deepEqual(lossy.ccrHashes, []);
});

test("compress treats HTTP 200 with compression_skipped as a failure without leaking prompt text", async () => {
  handler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        messages: [{ role: "user", content: "SUPER_SECRET_PROMPT_TEXT" }],
        compression_skipped: true,
        skip_reason: "pipeline_timeout",
      }),
    );
  };
  await startFakeUds();
  const client = new HeadroomClient({ socketPath });
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [{ role: "user", content: "SUPER_SECRET_PROMPT_TEXT" }], config: { mode: "ccr" } }),
    (err: unknown) => {
      assert.ok(err instanceof HeadroomClientError);
      assert.equal(err.code, "compression_skipped");
      assert.match(err.message, /pipeline_timeout/);
      assert.ok(!err.message.includes("SUPER_SECRET_PROMPT_TEXT"));
      return true;
    },
  );

  // Also when compression_skipped is a non-empty string reason.
  handler = (_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        messages: [{ role: "user", content: "x" }],
        compression_skipped: "internal_error",
      }),
    );
  };
  await assert.rejects(
    client.compress({ model: "gpt-4o", messages: [{ role: "user", content: "x" }], config: { mode: "ccr" } }),
    errorCode("compression_skipped"),
  );
});

test("retrieve handles 200, 404 -> null, 500 -> http_error, and rejects path traversal hashes", async () => {
  handler = (req, _body, res) => {
    if (req.url === "/v1/retrieve/valid_hash-1") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ hash: "valid_hash-1", content: "original payload", metadata: { count: 42 } }),
      );
      return;
    }
    if (req.url === "/v1/retrieve/missing") {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ detail: "not found" }));
      return;
    }
    res.writeHead(500).end("boom");
  };
  await startFakeUds();
  const client = new HeadroomClient({ socketPath });

  const found = await client.retrieve("valid_hash-1");
  assert.ok(found);
  assert.equal(found.hash, "valid_hash-1");
  assert.equal(found.originalContent, "original payload");
  assert.deepEqual(found.metadata, { count: 42 });

  assert.equal(await client.retrieve("missing"), null);
  await assert.rejects(client.retrieve("server_err"), errorCode("http_error", 500));

  const before = recorded.length;
  for (const bad of ["../secret", "..", ".", "a/b", "a?x=1", "a b", ""]) {
    await assert.rejects(client.retrieve(bad), errorCode("invalid_request"));
  }
  assert.equal(recorded.length, before);
});

test("enforces timeout, AbortSignal cancellation, and maxResponseBytes", async () => {
  handler = (req, _body, res) => {
    if (req.url === "/livez") {
      // Never respond.
      return;
    }
    if (req.url === "/v1/retrieve/huge") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: "x".repeat(2048) }));
      return;
    }
    res.writeHead(200).end("{}");
  };
  await startFakeUds();
  const client = new HeadroomClient({ socketPath, maxResponseBytes: 512 });

  await assert.rejects(client.livez({ timeoutMs: 80 }), errorCode("timeout"));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);
  try {
    await assert.rejects(client.livez({ timeoutMs: 5_000, signal: controller.signal }), errorCode("aborted"));
  } finally {
    clearTimeout(timer);
  }

  await assert.rejects(client.retrieve("huge"), errorCode("invalid_response"));
});
