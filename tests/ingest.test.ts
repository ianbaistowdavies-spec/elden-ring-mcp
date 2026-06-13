import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, routeFor } from "../ingest/config.js";

test("routeFor matches a ranking-style filename to number_inline/tier_commentary", () => {
  const cfg = { routes: [
    { pattern: "ranking|worst to best", parse_mode: "number_inline" as const, annotation_kind: "tier_commentary", entity: "weapon", source_kind: "ranking" },
    { pattern: "location", parse_mode: "chapter" as const, annotation_kind: "location" },
  ] };
  const r = routeFor("My Weapon Ranking Worst To Best.txt", cfg);
  assert.equal(r?.parse_mode, "number_inline");
  assert.equal(r?.annotation_kind, "tier_commentary");
});

test("loadConfig throws a helpful error when the config is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "er-cfg-"));
  try {
    assert.throws(() => loadConfig(join(dir, "nope.json")), /Copy corpus.config.example.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("example config is valid JSON with at least one route and no real video titles", () => {
  const cfg = loadConfig("corpus.config.example.json");
  assert.ok(cfg.routes.length >= 1);
  // Guard against re-introducing identifying patterns: the example must stay generic.
  const blob = JSON.stringify(cfg).toLowerCase();
  for (const banned of ["vaati", "smough", "ironeye", "ian", "jack"]) {
    assert.ok(!blob.includes(banned), `example config leaked "${banned}"`);
  }
});
