import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listenLoopback } from "../support/proxy.ts";
import { listenerOwners, listeners, unsettledListeners } from "./listener-check.ts";

test("an unowned listener may settle before the bounded deadline, but a persistent one fails", async () => {
  let extra = true;
  const settled = await unsettledListeners(["keep"], {
    read: () => extra ? ["keep", "gone"] : ["keep"], ownersOf: () => [], timeoutMs: 200,
    pause: async () => { extra = false; },
  });
  assert.deepEqual(settled, []);
  const started = Date.now();
  const remaining = await unsettledListeners(["keep"], {
    read: () => ["keep", "stuck"], ownersOf: () => [], timeoutMs: 60, pause: (ms) => delay(ms),
  });
  assert.deepEqual(remaining, ["stuck"]);
  assert.ok(Date.now() - started >= 50);
});

test("a listener that still has an owner fails immediately without polling", async () => {
  let polls = 0;
  const remaining = await unsettledListeners(["keep"], {
    read: () => ["keep", "owned"], ownersOf: (inodes) => inodes.includes("owned") ? [123] : [], timeoutMs: 10_000,
    pause: async () => { polls += 1; },
  });
  assert.deepEqual(remaining, ["owned"]);
  assert.equal(polls, 0);
});

test("a deliberately leaked real listener is detected, and its close settles", async () => {
  const before = listeners();
  const wall = http.createServer((_request, response) => response.writeHead(204).end());
  const listening = await listenLoopback(wall);
  try {
    const added = listeners().filter((inode) => !before.includes(inode));
    assert.equal(added.length, 1);
    assert.ok(listenerOwners(added).length > 0, "the live listener has an owner");
    const started = Date.now();
    const leaked = await unsettledListeners(before);
    assert.deepEqual(leaked, added, "a listener of a live process is a leak");
    assert.ok(Date.now() - started < 2_000, "an owned leak is not excused by the grace period");
  } finally {
    await listening.close();
  }
  assert.deepEqual(await unsettledListeners(before), []);
});
