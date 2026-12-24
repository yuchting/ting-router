import assert from "node:assert/strict";
import { test } from "node:test";
import { AttemptLimiter } from "../../server/rate-limit.ts";

test("limits per client, refills over time and forgets on success", () => {
  let now = 0;
  const limiter = new AttemptLimiter({ perClient: 3, overall: 100, refillMs: 1000, maxClients: 10 }, () => now);
  for (let i = 0; i < 3; i++) assert.equal(limiter.take("a"), 0);
  assert.ok(limiter.take("a") > 0);
  assert.equal(limiter.take("b"), 0);
  now += 1000;
  assert.equal(limiter.take("a"), 0);
  assert.ok(limiter.take("a") > 0);
  limiter.reset("a");
  assert.equal(limiter.take("a"), 0);
});

test("many clients share an overall limit and bounded memory", () => {
  const limiter = new AttemptLimiter({ perClient: 3, overall: 20, refillMs: 1000, maxClients: 5 }, () => 0);
  let allowed = 0;
  for (let i = 0; i < 1000; i++) if (limiter.take(`client-${i}`) === 0) allowed++;
  assert.equal(allowed, 20);
  assert.ok(limiter.size <= 5);
});
