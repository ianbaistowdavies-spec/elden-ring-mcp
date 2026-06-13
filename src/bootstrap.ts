// One-shot pull from eldenring.fanapis.com into our SQLite.
// All entity types it exposes. dlc is set to 'base' across the board because
// the API was last updated before Shadow of the Erdtree shipped.

import { openDb, upsertItem } from "./db.js";
import type { Item, StatEntry, ScalingEntry } from "./schema.js";

interface FanapisEnvelope<T> {
  success: boolean;
  count: number;
  total: number;
  data: T[];
}

interface FanapisItem {
  id: string;
  name: string;
  image?: string;
  description?: string;
  category?: string;
  weight?: number;
  attack?: StatEntry[];
  defence?: StatEntry[];
  scalesWith?: ScalingEntry[];
  requiredAttributes?: StatEntry[];
  effect?: string;
  cost?: number;
  slots?: number;
  // catch-all for everything else
  [k: string]: unknown;
}

const ENDPOINTS: { endpoint: string; entityType: string }[] = [
  { endpoint: "weapons", entityType: "weapon" },
  { endpoint: "armors", entityType: "armor" },
  { endpoint: "ammos", entityType: "ammo" },
  { endpoint: "ashes", entityType: "ash" },
  { endpoint: "bosses", entityType: "boss" },
  { endpoint: "classes", entityType: "class" },
  { endpoint: "creatures", entityType: "creature" },
  { endpoint: "incantations", entityType: "spell" },
  { endpoint: "items", entityType: "item" },
  { endpoint: "locations", entityType: "location" },
  { endpoint: "npcs", entityType: "npc" },
  { endpoint: "shields", entityType: "shield" },
  { endpoint: "sorceries", entityType: "spell" },
  { endpoint: "spirits", entityType: "spirit" },
  { endpoint: "talismans", entityType: "talisman" },
];

const PAGE = 100;
const BASE_URL = "https://eldenring.fanapis.com/api";

async function fetchPage<T>(endpoint: string, page: number): Promise<FanapisEnvelope<T>> {
  const url = `${BASE_URL}/${endpoint}?limit=${PAGE}&page=${page}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return (await res.json()) as FanapisEnvelope<T>;
}

function fanapisToItem(raw: FanapisItem, entityType: string): Item {
  const { id, name, image: _image, description, category, weight, attack, defence,
    scalesWith, requiredAttributes, effect, cost, slots, ...rest } = raw;
  return {
    id,
    entityType,
    name,
    dlc: "base",
    category,
    description,
    weight,
    attack,
    defence,
    scaling: scalesWith,
    requirements: requiredAttributes,
    effect,
    costFp: typeof cost === "number" ? cost : undefined,
    slotsUsed: typeof slots === "number" ? slots : undefined,
    extra: Object.keys(rest).length > 0 ? (rest as Record<string, unknown>) : undefined,
  };
}

async function bootstrap(): Promise<void> {
  const db = openDb();
  const tx = db.transaction((items: Item[]) => {
    for (const item of items) upsertItem(db, item);
  });

  let grandTotal = 0;
  for (const { endpoint, entityType } of ENDPOINTS) {
    let page = 0;
    let totalForEndpoint = 0;
    const batch: Item[] = [];
    while (true) {
      const env = await fetchPage<FanapisItem>(endpoint, page);
      for (const raw of env.data) {
        if (!raw.id || !raw.name) continue;
        batch.push(fanapisToItem(raw, entityType));
      }
      totalForEndpoint += env.data.length;
      if (env.data.length < PAGE) break;
      page += 1;
      if (page > 100) {
        console.error(`[bootstrap] runaway pagination on ${endpoint}, breaking`);
        break;
      }
    }
    tx(batch);
    console.log(`[bootstrap] ${endpoint} (${entityType}): ${totalForEndpoint} rows`);
    grandTotal += totalForEndpoint;
  }

  const count = (db.prepare(`SELECT COUNT(*) AS n FROM items`).get() as { n: number }).n;
  console.log(`[bootstrap] done — ${grandTotal} fetched, ${count} rows in DB`);
  db.close();
}

bootstrap().catch((err) => {
  console.error("[bootstrap] failed:", err);
  process.exit(1);
});
