// Load the hand-curated SotE delta into SQLite.
// Source-of-truth file: ../data/sote-delta.json (tracked in the repo, so it
// survives a data wipe and is reproducible from git.
// Schema matches the Item interface, with dlc set to 'sote'.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { openDb, upsertItem } from "./db.js";
import type { Item } from "./schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const DELTA_PATH = process.env.SOTE_DELTA ?? join(here, "..", "data", "sote-delta.json");

interface DeltaFile {
  version: number;
  generated: string;
  source_note: string;
  items: Array<Omit<Item, "dlc"> & { dlc?: "sote" }>;
}

function main(): void {
  const raw = readFileSync(DELTA_PATH, "utf8");
  const parsed = JSON.parse(raw) as DeltaFile;
  console.log(`[load-sote] file v${parsed.version}, ${parsed.items.length} items, generated ${parsed.generated}`);

  const db = openDb();
  const tx = db.transaction((items: Item[]) => {
    for (const item of items) upsertItem(db, item);
  });
  const items: Item[] = parsed.items.map((i) => ({ ...i, dlc: "sote" }));
  tx(items);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM items WHERE dlc = 'sote'`).get() as { n: number }).n;
  console.log(`[load-sote] done — ${n} SotE rows in DB`);
  db.close();
}

main();
