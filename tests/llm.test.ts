// llm.ts reads env vars at call time (not module load), so plain imports work
// without the ?nokey/?withkey query-suffix cache-busting trick. Each test sets
// process.env before calling chat() and the function picks up the current value.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chat } from "../src/llm.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("chat throws a clear error when LLM_API_KEY is unset", async () => {
  delete process.env.LLM_API_KEY;
  await assert.rejects(() => chat([{ role: "user", content: "hi" }]), /LLM_API_KEY is required/);
});

test("chat posts to the configured endpoint and returns content", async () => {
  process.env.LLM_API_KEY = "test-key";
  process.env.LLM_BASE_URL = "https://example.test/v1";
  process.env.LLM_MODEL = "test-model";
  process.env.LLM_DELAY_MS = "0";
  let seenUrl = ""; let seenAuth = "";
  globalThis.fetch = (async (url: any, init: any) => {
    seenUrl = String(url); seenAuth = init.headers.authorization;
    return new Response(JSON.stringify({ choices: [{ message: { content: "hello back" } }] }), { status: 200 });
  }) as typeof fetch;
  const out = await chat([{ role: "user", content: "hi" }]);
  assert.equal(out, "hello back");
  assert.equal(seenUrl, "https://example.test/v1/chat/completions");
  assert.equal(seenAuth, "Bearer test-key");
});
