import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertItem } from "../src/db.js";

// Build a tiny fixture DB, point the server at it via ELDEN_RING_DB, speak MCP
// over stdio (initialize → tools/call), assert responses.
function buildFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "er-mcp-"));
  const dbPath = join(dir, "fixture.db");
  const db = openDb(dbPath);
  upsertItem(db, { id: "w1", entityType: "weapon", name: "Greatsword", dlc: "base", category: "Colossal Sword", scaling: [{ name: "Str", scaling: "C" }] });
  db.close();
  return dbPath;
}

function rpc(child: ReturnType<typeof spawn>, msg: object): Promise<any> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === (msg as any).id) { child.stdout!.off("data", onData); resolve(parsed); return; }
        } catch { /* partial line, keep buffering */ }
      }
    };
    child.stdout!.on("data", onData);
    child.on("error", reject);
    child.stdin!.write(JSON.stringify(msg) + "\n");
  });
}

test("server: lookup_item returns the fixture weapon; get_lore is gracefully empty", async () => {
  const dbPath = buildFixture();
  const child = spawn("npx", ["tsx", "src/server.ts"], {
    env: { ...process.env, ELDEN_RING_DB: dbPath },
    stdio: ["pipe", "pipe", "inherit"],
    shell: process.platform === "win32",
  });
  try {
    await rpc(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const look = await rpc(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup_item", arguments: { name: "Greatsword" } } });
    assert.match(look.result.content[0].text, /Greatsword/);

    const lore = await rpc(child, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_lore", arguments: { name: "Greatsword" } } });
    assert.match(lore.result.content[0].text, /no lore notes are on file/i);
  } finally {
    child.kill("SIGTERM");
    // Wait for the child (and its shell wrapper on Windows) to release file handles.
    await new Promise<void>((res) => setTimeout(res, 500));
    try {
      rmSync(dbPath.replace(/fixture\.db$/, ""), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup failures — temp dir will be swept by OS */ }
  }
});
