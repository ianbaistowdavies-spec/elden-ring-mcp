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

test("example config is structurally valid: routes present, every parse_mode known", () => {
  const cfg = loadConfig("corpus.config.example.json");
  assert.ok(cfg.routes.length >= 1, "example config should have at least one route");
  const modes = new Set(["chapter", "number_inline", "llm_lore", "skip"]);
  for (const r of cfg.routes) {
    assert.ok(modes.has(r.parse_mode), `unknown parse_mode "${r.parse_mode}"`);
    assert.ok(typeof r.pattern === "string" && r.pattern.length > 0, "route needs a pattern");
    assert.ok(typeof r.annotation_kind === "string" && r.annotation_kind.length > 0, "route needs an annotation_kind");
  }
});
// NOTE: there is deliberately no "contains no sensitive words" assertion here.
// Such a check can only work by embedding the very strings it guards against,
// which (a) would ship those strings in this public file and (b) would make any
// repo-wide leak grep hit this detector instead of real leaks. The clean-room
// privacy sweep lives in the maintainer's release process, not in a committed test.
