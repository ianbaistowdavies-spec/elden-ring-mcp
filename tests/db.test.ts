import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertItem, findByName, findBestMatch, searchWeapons, getAnnotations, upsertAnnotation } from "../src/db.js";

function freshDb() {
  // openDb runs initSchema; ":memory:" keeps it isolated per test.
  return openDb(":memory:");
}

test("upsert + findByName round-trips a weapon", () => {
  const db = freshDb();
  upsertItem(db, { id: "w1", entityType: "weapon", name: "Greatsword", dlc: "base", category: "Colossal Sword", requirements: [{ name: "Str", amount: 31 }], scaling: [{ name: "Str", scaling: "C" }] });
  const hits = findByName(db, "greatsword");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, "Greatsword");
  db.close();
});

test("searchWeapons filters by scaling grade and stat cap", () => {
  const db = freshDb();
  upsertItem(db, { id: "w1", entityType: "weapon", name: "Heavy Axe", dlc: "base", category: "Axe", requirements: [{ name: "Str", amount: 20 }], scaling: [{ name: "Str", scaling: "B" }] });
  upsertItem(db, { id: "w2", entityType: "weapon", name: "Wizard Staff", dlc: "base", category: "Staff", requirements: [{ name: "Int", amount: 60 }], scaling: [{ name: "Int", scaling: "S" }] });
  const strong = searchWeapons(db, { scaling: "Str" });
  assert.deepEqual(strong.map((i) => i.id), ["w1"]);
  const affordable = searchWeapons(db, { maxStr: 25 });
  assert.ok(affordable.some((i) => i.id === "w1"));
  // w2 has no Str requirement, so maxStr:25 does NOT exclude it (the cap only
  // excludes weapons whose requirement for THAT stat exceeds the cap).
  assert.ok(affordable.some((i) => i.id === "w2"));
  db.close();
});

test("annotations attach with source attribution and read back by kind", () => {
  const db = freshDb();
  upsertItem(db, { id: "t1", entityType: "talisman", name: "Test Talisman", dlc: "sote" });
  upsertAnnotation(db, { itemId: "t1", kind: "location", source: "example-guide", body: "Found behind the test gate.", rankInSource: undefined });
  const anns = getAnnotations(db, "t1", "location");
  assert.equal(anns.length, 1);
  assert.equal(anns[0].source, "example-guide");
  assert.equal(getAnnotations(db, "t1", "tier_commentary").length, 0);
  db.close();
});

test("findBestMatch honours entity_type constraint", () => {
  const db = freshDb();
  upsertItem(db, { id: "i-spell", entityType: "spell", name: "Beast Claw", dlc: "base" });
  upsertItem(db, { id: "i-weap", entityType: "weapon", name: "Beast Claw", dlc: "sote" });
  assert.equal(findBestMatch(db, "Beast Claw", "weapon")?.id, "i-weap");
  assert.equal(findBestMatch(db, "Beast Claw", "spell")?.id, "i-spell");
  db.close();
});
