import Database from "better-sqlite3";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  initSchema,
  type Item,
  rowToItem,
  type ItemRow,
  type Annotation,
  type AnnotationRow,
  type AnnotationKind,
  rowToAnnotation,
} from "./schema.js";

const here = dirname(fileURLToPath(import.meta.url));
// Public extraction: DB path is env-driven, default <repo>/data/elden-ring.db.
const DEFAULT_DB_PATH = process.env.ELDEN_RING_DB ?? join(here, "..", "data", "elden-ring.db");

export function openDb(path: string = DEFAULT_DB_PATH): Database.Database {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  initSchema(db);
  return db;
}

export function upsertItem(db: Database.Database, item: Item): void {
  const stmt = db.prepare(`
    INSERT INTO items (id, entity_type, name, dlc, category, description, weight,
      attack_json, defence_json, scaling_json, requirements_json,
      effect, cost_fp, slots_used, moveset, extra_json)
    VALUES (@id, @entity_type, @name, @dlc, @category, @description, @weight,
      @attack_json, @defence_json, @scaling_json, @requirements_json,
      @effect, @cost_fp, @slots_used, @moveset, @extra_json)
    ON CONFLICT(id) DO UPDATE SET
      entity_type=excluded.entity_type, name=excluded.name, dlc=excluded.dlc,
      category=excluded.category, description=excluded.description, weight=excluded.weight,
      attack_json=excluded.attack_json, defence_json=excluded.defence_json,
      scaling_json=excluded.scaling_json, requirements_json=excluded.requirements_json,
      effect=excluded.effect, cost_fp=excluded.cost_fp, slots_used=excluded.slots_used,
      moveset=excluded.moveset, extra_json=excluded.extra_json
  `);
  stmt.run({
    id: item.id,
    entity_type: item.entityType,
    name: item.name,
    dlc: item.dlc,
    category: item.category ?? null,
    description: item.description ?? null,
    weight: item.weight ?? null,
    attack_json: item.attack ? JSON.stringify(item.attack) : null,
    defence_json: item.defence ? JSON.stringify(item.defence) : null,
    scaling_json: item.scaling ? JSON.stringify(item.scaling) : null,
    requirements_json: item.requirements ? JSON.stringify(item.requirements) : null,
    effect: item.effect ?? null,
    cost_fp: item.costFp ?? null,
    slots_used: item.slotsUsed ?? null,
    moveset: item.moveset ?? null,
    extra_json: item.extra ? JSON.stringify(item.extra) : null,
  });
}

export function findByName(db: Database.Database, name: string, limit = 10): Item[] {
  const exact = db.prepare(
    `SELECT * FROM items WHERE name = ? COLLATE NOCASE LIMIT ?`,
  ).all(name, limit) as ItemRow[];
  if (exact.length > 0) return exact.map(rowToItem);
  const like = db.prepare(
    `SELECT * FROM items WHERE name LIKE ? COLLATE NOCASE ORDER BY length(name) ASC LIMIT ?`,
  ).all(`%${name}%`, limit) as ItemRow[];
  return like.map(rowToItem);
}

export function getById(db: Database.Database, id: string): Item | undefined {
  const r = db.prepare(`SELECT * FROM items WHERE id = ?`).get(id) as ItemRow | undefined;
  return r ? rowToItem(r) : undefined;
}

export interface WeaponSearchFilters {
  category?: string;
  dlc?: "base" | "sote";
  scaling?: string;  // 'Str' | 'Dex' | 'Int' | 'Fai' | 'Arc' -- best scaling grade is C or better
  maxStr?: number;
  maxDex?: number;
  maxInt?: number;
  maxFai?: number;
  maxArc?: number;
  limit?: number;
}

const STAT_KEYS = ["Str", "Dex", "Int", "Fai", "Arc"] as const;
const GOOD_GRADES = new Set(["S", "A", "B", "C"]);

export function searchWeapons(db: Database.Database, f: WeaponSearchFilters): Item[] {
  const where: string[] = [`entity_type = 'weapon'`];
  const params: (string | number)[] = [];
  if (f.category) { where.push(`category = ?`); params.push(f.category); }
  if (f.dlc) { where.push(`dlc = ?`); params.push(f.dlc); }
  const limit = Math.min(f.limit ?? 50, 200);
  // JS-level filters (scaling, stat caps) operate after the SQL fetch, so we
  // must not apply LIMIT before them -- do a broad fetch and slice afterward.
  const needsJsFilter = !!(f.scaling || f.maxStr != null || f.maxDex != null || f.maxInt != null || f.maxFai != null || f.maxArc != null);
  const sqlLimit = needsJsFilter ? 2000 : limit;
  const sql = `SELECT * FROM items WHERE ${where.join(" AND ")} LIMIT ?`;
  const rows = db.prepare(sql).all(...params, sqlLimit) as ItemRow[];
  let items = rows.map(rowToItem);
  if (f.scaling) {
    const want = f.scaling.toLowerCase();
    items = items.filter((it) =>
      it.scaling?.some((s) => s.name.toLowerCase() === want && GOOD_GRADES.has(s.scaling)),
    );
  }
  const caps: Record<string, number | undefined> = {
    Str: f.maxStr, Dex: f.maxDex, Int: f.maxInt, Fai: f.maxFai, Arc: f.maxArc,
  };
  const anyCap = STAT_KEYS.some((k) => caps[k] != null);
  if (anyCap) {
    items = items.filter((it) => {
      if (!it.requirements) return true;
      for (const r of it.requirements) {
        const cap = caps[r.name as keyof typeof caps];
        if (cap != null && r.amount > cap) return false;
      }
      return true;
    });
  }
  return needsJsFilter ? items.slice(0, limit) : items;
}

export function listCategories(db: Database.Database, entityType: string): string[] {
  const rows = db.prepare(
    `SELECT DISTINCT category FROM items WHERE entity_type = ? AND category IS NOT NULL ORDER BY category`,
  ).all(entityType) as { category: string }[];
  return rows.map((r) => r.category);
}

export function compareItems(db: Database.Database, ids: string[]): Item[] {
  const placeholders = ids.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT * FROM items WHERE id IN (${placeholders})`,
  ).all(...ids) as ItemRow[];
  return rows.map(rowToItem);
}

// --- Annotations ------------------------------------------------------------

export function upsertAnnotation(db: Database.Database, a: Annotation): void {
  db.prepare(`
    INSERT INTO item_annotations (item_id, kind, source, rank_in_source, body, extra_json)
    VALUES (@item_id, @kind, @source, @rank_in_source, @body, @extra_json)
    ON CONFLICT(item_id, kind, source) DO UPDATE SET
      rank_in_source = excluded.rank_in_source,
      body = excluded.body,
      extra_json = excluded.extra_json
  `).run({
    item_id: a.itemId,
    kind: a.kind,
    source: a.source,
    rank_in_source: a.rankInSource ?? null,
    body: a.body,
    extra_json: a.extra ? JSON.stringify(a.extra) : null,
  });
}

export function getAnnotations(
  db: Database.Database,
  itemId: string,
  kind?: AnnotationKind,
): Annotation[] {
  const rows = kind
    ? (db.prepare(`SELECT * FROM item_annotations WHERE item_id = ? AND kind = ?`).all(itemId, kind) as AnnotationRow[])
    : (db.prepare(`SELECT * FROM item_annotations WHERE item_id = ?`).all(itemId) as AnnotationRow[]);
  return rows.map(rowToAnnotation);
}

/**
 * Look up the best item match for a free-form name, optionally constrained
 * by entity_type. Strategy: exact (case-insensitive) -> name LIKE 'X%' ->
 * name LIKE '%X%' (substring). The entity_type filter helps avoid e.g.
 * matching the "Beast Claw" incantation when the caller wants the SotE
 * weapon (they share a name).
 */
export function findBestMatch(
  db: Database.Database,
  name: string,
  entityType?: string,
): Item | undefined {
  const where = entityType ? "entity_type = ? AND" : "";
  const params = entityType ? [entityType, name] : [name];

  const exact = db.prepare(
    `SELECT * FROM items WHERE ${where} name = ? COLLATE NOCASE LIMIT 1`,
  ).get(...params) as ItemRow | undefined;
  if (exact) return rowToItem(exact);

  const prefix = db.prepare(
    `SELECT * FROM items WHERE ${where} name LIKE ? COLLATE NOCASE ORDER BY length(name) ASC LIMIT 1`,
  ).get(...(entityType ? [entityType, `${name}%`] : [`${name}%`])) as ItemRow | undefined;
  if (prefix) return rowToItem(prefix);

  const sub = db.prepare(
    `SELECT * FROM items WHERE ${where} name LIKE ? COLLATE NOCASE ORDER BY length(name) ASC LIMIT 1`,
  ).get(...(entityType ? [entityType, `%${name}%`] : [`%${name}%`])) as ItemRow | undefined;
  return sub ? rowToItem(sub) : undefined;
}
