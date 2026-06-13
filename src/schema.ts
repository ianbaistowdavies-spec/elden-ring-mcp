import type Database from "better-sqlite3";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  name TEXT NOT NULL,
  dlc TEXT NOT NULL DEFAULT 'base',
  category TEXT,
  description TEXT,
  weight REAL,
  attack_json TEXT,
  defence_json TEXT,
  scaling_json TEXT,
  requirements_json TEXT,
  effect TEXT,
  cost_fp REAL,
  slots_used INTEGER,
  moveset TEXT,
  extra_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_name ON items(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_items_entity ON items(entity_type);
CREATE INDEX IF NOT EXISTS idx_items_dlc ON items(dlc);
CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);

-- Annotations: prose / opinion / location notes per item, attributed to a
-- specific external source. Multiple rows per item are expected -- e.g. a
-- talisman might have a location note from one guide AND a tier-list
-- commentary from another. Kind enumerates what shape the note takes;
-- consumers (the brain, the MCP tools) decide which to surface for which
-- question. Source-attributed so we can say "according to so-and-so".
CREATE TABLE IF NOT EXISTS item_annotations (
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- 'location' | 'tier_commentary' | 'incantation_usage' | 'catalyst_scaling'
  source TEXT NOT NULL,           -- filename or other provenance handle
  rank_in_source INTEGER,         -- nullable; ranking videos populate this, location guides don't
  body TEXT NOT NULL,             -- cleaned prose
  extra_json TEXT,                -- catch-all (raw_title, chapter_index, source_kind, item_name)
  PRIMARY KEY (item_id, kind, source)
);
CREATE INDEX IF NOT EXISTS idx_annotations_item ON item_annotations(item_id);
CREATE INDEX IF NOT EXISTS idx_annotations_kind ON item_annotations(kind);
`;

export interface ItemRow {
  id: string;
  entity_type: string;
  name: string;
  dlc: "base" | "sote";
  category: string | null;
  description: string | null;
  weight: number | null;
  attack_json: string | null;
  defence_json: string | null;
  scaling_json: string | null;
  requirements_json: string | null;
  effect: string | null;
  cost_fp: number | null;
  slots_used: number | null;
  moveset: string | null;
  extra_json: string | null;
}

export interface StatEntry { name: string; amount: number }
export interface ScalingEntry { name: string; scaling: string }

export interface Item {
  id: string;
  entityType: string;
  name: string;
  dlc: "base" | "sote";
  category?: string;
  description?: string;
  weight?: number;
  attack?: StatEntry[];
  defence?: StatEntry[];
  scaling?: ScalingEntry[];
  requirements?: StatEntry[];
  effect?: string;
  costFp?: number;
  slotsUsed?: number;
  moveset?: string;
  extra?: Record<string, unknown>;
}

export function rowToItem(r: ItemRow): Item {
  const parse = <T>(s: string | null): T | undefined =>
    s == null ? undefined : (JSON.parse(s) as T);
  return {
    id: r.id,
    entityType: r.entity_type,
    name: r.name,
    dlc: r.dlc,
    category: r.category ?? undefined,
    description: r.description ?? undefined,
    weight: r.weight ?? undefined,
    attack: parse<StatEntry[]>(r.attack_json),
    defence: parse<StatEntry[]>(r.defence_json),
    scaling: parse<ScalingEntry[]>(r.scaling_json),
    requirements: parse<StatEntry[]>(r.requirements_json),
    effect: r.effect ?? undefined,
    costFp: r.cost_fp ?? undefined,
    slotsUsed: r.slots_used ?? undefined,
    moveset: r.moveset ?? undefined,
    extra: parse<Record<string, unknown>>(r.extra_json),
  };
}

export function initSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);
}

// --- Annotations ------------------------------------------------------------

export type AnnotationKind =
  | "location"
  | "tier_commentary"
  | "incantation_usage"
  | "catalyst_scaling"
  | "authoritative_stats"
  | "lore_note"
  | "community_opinion";

export interface Annotation {
  itemId: string;
  kind: AnnotationKind;
  source: string;
  rankInSource?: number;
  body: string;
  extra?: Record<string, unknown>;
}

export interface AnnotationRow {
  item_id: string;
  kind: string;
  source: string;
  rank_in_source: number | null;
  body: string;
  extra_json: string | null;
}

export function rowToAnnotation(r: AnnotationRow): Annotation {
  return {
    itemId: r.item_id,
    kind: r.kind as AnnotationKind,
    source: r.source,
    rankInSource: r.rank_in_source ?? undefined,
    body: r.body,
    extra: r.extra_json ? (JSON.parse(r.extra_json) as Record<string, unknown>) : undefined,
  };
}
