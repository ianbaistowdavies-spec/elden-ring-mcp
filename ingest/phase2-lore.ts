// Corpus ingest — Phase 2 (LLM-based lore extraction).
//
// Processes narrative/lore transcript files identified by llm_lore routes in
// corpus.config.json. Uses the pluggable LLM client (src/llm.ts) to extract
// per-entity lore annotations and writes them as kind='lore_note'.
//
// Strategy:
//   1. Chunk each file into ~1500-word segments with 200-word overlap.
//   2. For each chunk: ask the LLM to extract (entity_name, entity_type,
//      lore_note) triples for every meaningfully discussed entity.
//   3. Fuzzy-match entity names against the items table; create placeholder
//      rows for entities not in the DB.
//   4. Upsert annotations with kind='lore_note', source=filename.
//
// Idempotent: (item_id, kind, source) is the annotation PK.
// Rate-limited: controlled by LLM_DELAY_MS in src/llm.ts.
//
// Set LLM_API_KEY, LLM_BASE_URL, LLM_MODEL as needed. Defaults to Groq.
//
// Usage:
//   npx tsx --env-file-if-exists=.env ingest/run.ts      (all phases)
//   npx tsx --env-file-if-exists=.env ingest/phase2-lore.ts --dry-run

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { openDb, findBestMatch, upsertItem, upsertAnnotation } from "../src/db.js";
import { chat, llmModel } from "../src/llm.js";
import { loadConfig, routeFor } from "./config.js";

// ─── Config ──────────────────────────────────────────────────────────────────

/** Chunk size in words. ~1500 words stays within typical TPM limits. */
const CHUNK_WORDS = 1500;
/** Overlap in words — ensures entities near chunk boundaries are not lost. */
const OVERLAP_WORDS = 200;
/** Minimum chars for a lore note to be stored (filters LLM filler). */
const MIN_LORE_NOTE_CHARS = 60;
/** Delay between LLM calls (ms). */
const CALL_DELAY_MS = 2000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 10_000;

const DRY_RUN = process.argv.includes("--dry-run");
const FILE_FILTER = (() => {
  const idx = process.argv.indexOf("--file");
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

// ─── Chunker ─────────────────────────────────────────────────────────────────

function chunkText(text: string): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const chunks: string[] = [];
  let i = 0;
  while (i < words.length) {
    const chunk = words.slice(i, i + CHUNK_WORDS).join(" ");
    chunks.push(chunk);
    i += CHUNK_WORDS - OVERLAP_WORDS;
    if (i >= words.length) break;
  }
  return chunks;
}

// ─── Extraction prompt ────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are an Elden Ring lore expert. You will be given a transcript chunk from a video about Elden Ring lore, story, or game content.

Extract structured lore annotations for each Elden Ring entity that is *meaningfully discussed* — not just name-dropped in passing. "Meaningfully discussed" means the text explains backstory, abilities, significance, relationships, location, or narrative importance.

Return ONLY a raw JSON array using EXACTLY these field names:

[
  {
    "entity_name": "Messmer the Impaler",
    "entity_type": "boss",
    "lore_note": "Messmer was Marika's secret son, hidden beneath the Shadow Realm due to his serpent-fire lineage. He served as warden of the Erdtree's shadow, purging those who threatened it."
  },
  {
    "entity_name": "Frenzied Flame",
    "entity_type": "concept",
    "lore_note": "The Frenzied Flame is a corrosive force antithetical to the Erdtree, born from the accumulation of suffering and madness. It seeks to undo all boundaries and merge existence into chaos."
  }
]

entity_type must be exactly one of: boss | npc | weapon | talisman | spell | armor | spirit_ash | ash_of_war | location | faction | concept

Rules:
- Use EXACTLY the three field names: entity_name, entity_type, lore_note
- entity_name = canonical in-game name (not pronouns, not nicknames)
- lore_note = 2-5 sentences from THIS text only; do NOT invent details
- Omit entities only mentioned by name with no explanation
- Omit generic mechanics (stamina, Flasks) unless the text gives lore context
- If nothing meaningful is discussed, return []
- NO markdown fences, NO extra fields, NO explanation outside the array`;

const USER_PROMPT_TEMPLATE = (chunk: string) =>
  `Here is the transcript chunk to analyse:\n\n---\n${chunk}\n---\n\nExtract lore annotations as a JSON array.`;

// ─── LLM call with retry ──────────────────────────────────────────────────────

interface LoreEntry {
  entity_name: string;
  entity_type: string;
  lore_note: string;
}

/** Resolve a raw LLM response object to our canonical LoreEntry shape.
 *  Handles field-name variations (name/entity_name, type/entity_type, description/lore_note). */
function normaliseLoreItem(item: unknown): LoreEntry | null {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;

  // entity_name — accept 'name', 'entity', 'entity_name'
  const rawName = (obj.entity_name ?? obj.name ?? obj.entity ?? "") as string;
  if (typeof rawName !== "string" || rawName.trim().length === 0) return null;

  // entity_type — accept 'type', 'kind', 'entity_type'
  let rawType = (obj.entity_type ?? obj.type ?? obj.kind ?? "concept") as string;
  if (typeof rawType !== "string") rawType = "concept";

  // lore_note — accept 'lore_note', 'description', 'lore', 'note', 'text', 'summary'
  const rawNote = (
    obj.lore_note ?? obj.description ?? obj.lore ?? obj.note ?? obj.text ?? obj.summary ?? ""
  ) as string;
  if (typeof rawNote !== "string" || rawNote.trim().length < MIN_LORE_NOTE_CHARS) return null;

  return {
    entity_name: rawName.trim(),
    entity_type: rawType.trim().toLowerCase(),
    lore_note: rawNote.trim(),
  };
}

async function extractLore(chunk: string, sourceHint: string): Promise<LoreEntry[]> {
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: USER_PROMPT_TEMPLATE(chunk) },
  ];

  let raw: string | null = null;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      raw = await chat(messages, { maxTokens: 4096, temperature: 0.1 });
      raw = raw.trim();
      break;
    } catch (err) {
      const msg = (err as Error).message;
      const isRetryable = /503|502|429|overloaded|unavailable|rate.?limit/i.test(msg);
      if (isRetryable && attempt < MAX_RETRIES - 1) {
        const wait = RETRY_BASE_MS * (attempt + 1);
        console.warn(`  [lore] retryable error (attempt ${attempt + 1}), waiting ${wait / 1000}s: ${msg.slice(0, 80)}`);
        await sleep(wait);
        continue;
      }
      console.warn(`  [lore] LLM call failed for ${sourceHint}: ${msg.slice(0, 120)}`);
      return [];
    }
  }
  if (raw == null) return [];

  // Extract and parse JSON robustly — handles markdown fences, preamble text,
  // trailing explanation, and truncated responses (missing closing bracket).
  function tryParse(jsonStr: string): LoreEntry[] | null {
    try {
      const parsed = JSON.parse(jsonStr) as unknown;
      if (!Array.isArray(parsed)) return null;
      const valid: LoreEntry[] = [];
      for (const item of parsed) {
        const e = normaliseLoreItem(item);
        if (e) valid.push(e);
      }
      return valid;
    } catch {
      return null;
    }
  }

  const arrayStart = raw.indexOf("[");
  if (arrayStart === -1) {
    console.warn(`  [lore] no '[' found for ${sourceHint}:`, raw.slice(0, 120));
    return [];
  }

  // Strategy 1: first '[' to last ']' (the common case)
  const arrayEnd = raw.lastIndexOf("]");
  if (arrayEnd > arrayStart) {
    const result = tryParse(raw.slice(arrayStart, arrayEnd + 1));
    if (result) return result;
  }

  // Strategy 2: truncated response — try to close the last open object + array
  const partial = raw.slice(arrayStart).trimEnd();
  const candidates = [
    partial + "]",
    partial + "}]",
    partial + "\"}]",
  ];
  for (const candidate of candidates) {
    const result = tryParse(candidate);
    if (result && result.length > 0) {
      console.warn(`  [lore] repaired truncated JSON for ${sourceHint} (${result.length} entries)`);
      return result;
    }
  }

  // Strategy 3: drop the last incomplete item (find last complete {...})
  const lastClose = partial.lastIndexOf("}");
  if (lastClose > 0) {
    const trimmed = partial.slice(0, lastClose + 1).trimEnd().replace(/,\s*$/, "") + "]";
    const result = tryParse(trimmed);
    if (result && result.length > 0) {
      console.warn(`  [lore] dropped last incomplete item for ${sourceHint} (${result.length} entries kept)`);
      return result;
    }
  }

  console.warn(`  [lore] could not parse JSON for ${sourceHint}:`, raw.slice(0, 120));
  return [];
}

// ─── Slug helper ─────────────────────────────────────────────────────────────

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// ─── Entity type normaliser ───────────────────────────────────────────────────

const ENTITY_TYPE_MAP: Record<string, string> = {
  boss: "boss",
  npc: "npc",
  character: "npc",
  weapon: "weapon",
  talisman: "talisman",
  spell: "spell",
  sorcery: "spell",
  incantation: "spell",
  armor: "armor",
  armour: "armor",
  spirit_ash: "spirit_ash",
  "spirit ash": "spirit_ash",
  ash_of_war: "ash_of_war",
  "ash of war": "ash_of_war",
  skill: "ash_of_war",
  location: "location",
  faction: "faction",
  group: "faction",
  concept: "concept",
  mechanic: "concept",
  lore: "concept",
};

function normaliseEntityType(raw: string): string {
  return ENTITY_TYPE_MAP[raw.toLowerCase()] ?? "concept";
}

// ─── Sleep ────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Exported entry point ────────────────────────────────────────────────────

export async function runPhase2(): Promise<void> {
  if (DRY_RUN) console.log("[lore] DRY RUN — no DB writes, no LLM calls");

  const corpusDir = process.env.CORPUS_DIR ?? "corpus";
  const config = loadConfig();
  const db = DRY_RUN ? null : openDb();

  // Collect files with llm_lore routes
  let allFiles: string[];
  try {
    allFiles = await readdir(corpusDir);
  } catch {
    console.warn(`[lore] cannot read ${corpusDir}, skipping`);
    return;
  }

  const loreFiles = allFiles
    .filter((f) => f.endsWith(".txt"))
    .filter((f) => {
      const route = routeFor(f, config);
      return route?.parse_mode === "llm_lore";
    })
    .filter((f) => !FILE_FILTER || f.toLowerCase().includes(FILE_FILTER.toLowerCase()));

  console.log(`[lore] Phase 2 files to process: ${loreFiles.length} (using ${llmModel()})`);
  if (FILE_FILTER) console.log(`[lore] File filter: "${FILE_FILTER}"`);

  let totalAnnotations = 0;
  let totalPlaceholders = 0;
  let totalChunks = 0;
  let totalLlmCalls = 0;

  for (const fname of loreFiles) {
    const filePath = join(corpusDir, fname);
    console.log(`\n[lore] ── ${fname}`);

    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      console.warn(`  [lore] cannot read file: ${(err as Error).message}`);
      continue;
    }

    // Strip URL header lines from the top if present
    const cleaned = raw.replace(/^https?:\/\/\S+\n?/gm, "").replace(/\[&nbsp;__&nbsp;\]/g, "[bleep]");

    const chunks = chunkText(cleaned);
    console.log(`  words~${cleaned.split(/\s+/).length}  chunks=${chunks.length}`);

    const fileEntries: LoreEntry[] = [];

    for (let ci = 0; ci < chunks.length; ci++) {
      const sourceHint = `${fname} chunk ${ci + 1}/${chunks.length}`;
      totalChunks++;

      if (DRY_RUN) {
        process.stdout.write(`  [chunk ${ci + 1}/${chunks.length}] (dry-run)\n`);
        continue;
      }

      process.stdout.write(`  [chunk ${ci + 1}/${chunks.length}] calling LLM… `);
      const entries = await extractLore(chunks[ci], sourceHint);
      totalLlmCalls++;
      console.log(`${entries.length} entities`);
      fileEntries.push(...entries);

      if (ci < chunks.length - 1) await sleep(CALL_DELAY_MS);
    }

    if (DRY_RUN || !db) continue;

    // Deduplicate by entity_name within the file (keep longest lore_note per entity)
    const byName = new Map<string, LoreEntry>();
    for (const e of fileEntries) {
      const key = e.entity_name.toLowerCase().trim();
      const existing = byName.get(key);
      if (!existing || e.lore_note.length > existing.lore_note.length) {
        byName.set(key, e);
      }
    }
    const deduped = [...byName.values()];
    console.log(`  deduplicated: ${fileEntries.length} -> ${deduped.length} unique entities`);

    // Write to DB
    const txWrite = db.transaction((batch: LoreEntry[]) => {
      let fileAnnotations = 0;
      let filePlaceholders = 0;

      for (const e of batch) {
        const entityType = normaliseEntityType(e.entity_type);
        let match = findBestMatch(db, e.entity_name, entityType);
        // Fallback: search without entity type constraint (lore concepts span many types)
        if (!match) match = findBestMatch(db, e.entity_name);

        if (!match) {
          const id = `lore:${entityType}:${slugify(e.entity_name)}`;
          upsertItem(db, {
            id,
            entityType,
            name: e.entity_name,
            dlc: "base",
          });
          match = { id, entityType, name: e.entity_name, dlc: "base" };
          filePlaceholders++;
        }

        upsertAnnotation(db, {
          itemId: match.id,
          kind: "lore_note",
          source: fname,
          body: e.lore_note,
          extra: {
            entity_name_raw: e.entity_name,
            entity_type_raw: e.entity_type,
          },
        });
        fileAnnotations++;
      }

      totalAnnotations += fileAnnotations;
      totalPlaceholders += filePlaceholders;
      console.log(
        `  DB: ${fileAnnotations} annotations written` +
          (filePlaceholders > 0 ? `, ${filePlaceholders} new placeholders` : ""),
      );
    });

    txWrite(deduped);
  }

  // Summary
  console.log(`\n[lore] ── Summary ──────────────────────────────────────────`);
  console.log(`[lore] files processed  : ${loreFiles.length}`);
  console.log(`[lore] chunks processed : ${totalChunks}`);
  console.log(`[lore] LLM calls made   : ${totalLlmCalls}`);
  if (!DRY_RUN) {
    console.log(`[lore] annotations written : ${totalAnnotations}`);
    console.log(`[lore] new placeholders    : ${totalPlaceholders}`);

    if (db) {
      const annCount = (db.prepare(`SELECT COUNT(*) AS n FROM item_annotations WHERE kind = 'lore_note'`).get() as { n: number }).n;
      const totalAnn = (db.prepare(`SELECT COUNT(*) AS n FROM item_annotations`).get() as { n: number }).n;
      console.log(`[lore] lore_note rows in DB : ${annCount} (total annotations: ${totalAnn})`);
      db.close();
    }
  }
}

// Allow direct invocation
if (process.argv[1]?.endsWith("phase2-lore.ts") || process.argv[1]?.endsWith("phase2-lore.js")) {
  runPhase2().catch((err) => { console.error("[lore] fatal:", err); process.exit(1); });
}
