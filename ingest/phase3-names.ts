// Corpus ingest — Phase 3a (entity name extraction).
//
// Processes transcript files to enumerate every Elden Ring entity name
// mentioned and ensure it exists in the items table. No annotation body is
// written — just entity registration. This fills DB gaps (missing bosses,
// DLC weapons, spell school variants) so subsequent lore/opinion sweeps have
// something to attach to.
//
// Unlike Phase 2, this does NOT extract lore notes. It only asks:
//   "What Elden Ring entities (by name and type) appear in this text?"
//
// Configure target files via corpus.config.json routes with parse_mode=llm_lore
// and annotation_kind=lore_note. Or run with --file to target a specific file.
//
// Idempotent: items are upserted by (entity_type, name) slug — re-runs are safe.
//
// Usage:
//   npx tsx --env-file-if-exists=.env ingest/run.ts      (all phases)
//   npx tsx --env-file-if-exists=.env ingest/phase3-names.ts --dry-run
//   npx tsx --env-file-if-exists=.env ingest/phase3-names.ts --file "207 Bosses"

import { readFile, readdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { openDb, findBestMatch, upsertItem } from "../src/db.js";
import { chat, llmModel } from "../src/llm.js";
import { loadConfig, routeFor } from "./config.js";

// ─── Config ───────────────────────────────────────────────────────────────────

const CHUNK_WORDS = 1500;
const OVERLAP_WORDS = 150;
const CALL_DELAY_MS = 2000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 8_000;

const DRY_RUN = process.argv.includes("--dry-run");
const FILE_FILTER = process.argv.includes("--file")
  ? process.argv[process.argv.indexOf("--file") + 1]
  : null;

// ─── Entity types the corpus tracks ──────────────────────────────────────────

/** Levenshtein edit distance (case-insensitive). */
function editDistance(a: string, b: string): number {
  const s = a.toLowerCase(), t = b.toLowerCase();
  if (s === t) return 0;
  const m = s.length, n = t.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = s[i - 1] === t[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  return dp[m][n];
}

const KNOWN_ENTITY_TYPES = new Set([
  "weapon", "shield", "armor", "spell", "talisman", "ash_of_war",
  "spirit_ash", "boss", "npc", "location", "consumable", "item",
  "class", "ammo", "concept",
]);

function normaliseEntityType(raw: string | undefined | null): string {
  if (!raw) return "item";
  const s = raw.toLowerCase().trim()
    .replace(/\bsorcery\b/, "spell")
    .replace(/\bincantation\b/, "spell")
    .replace(/\bskill\b/, "ash_of_war")
    .replace(/\bspirit summon\b/, "spirit_ash")
    .replace(/\barea\b/, "location")
    .replace(/\bregion\b/, "location")
    .replace(/\bconsumable\b/, "consumable");
  return KNOWN_ENTITY_TYPES.has(s) ? s : "item";
}

// ─── Chunking ─────────────────────────────────────────────────────────────────

function stripTimestamps(text: string): string {
  return text
    .replace(/^\d+:\d{2}(?::\d{2})?\s+\d+\s+seconds?\s*/gim, "")
    .replace(/^\d+:\d{2}(?::\d{2})?\s*/gim, "")
    .replace(/\[\s*(?:music|applause|laughter)\s*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function chunkText(text: string): string[] {
  const ws = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let i = 0;
  while (i < ws.length) {
    chunks.push(ws.slice(i, i + CHUNK_WORDS).join(" "));
    i += CHUNK_WORDS - OVERLAP_WORDS;
  }
  return chunks;
}

function parseHeader(text: string): { title: string; body: string } {
  const lines = text.split("\n");
  let title = "";
  let bodyStart = 0;
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const m = lines[i].trim().match(/^(?:Title|Name)\s*:\s*(.+)/i);
    if (m) { title = m[1].trim(); bodyStart = i + 1; }
  }
  return { title, body: lines.slice(bodyStart).join("\n") };
}

// ─── LLM prompt ───────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a named-entity extractor for Elden Ring. Your only job is to list every specific named Elden Ring entity mentioned in the given text passage.

Rules:
- Include: bosses, weapons, spells (sorceries and incantations), talismans, ashes of war, spirit ashes, armor sets, NPCs, locations, key items
- Exclude: generic words (sword, cave, area), player pronouns, non-Elden-Ring proper nouns
- Use the exact name as it appears in the game (e.g. "Moonveil" not "moon sword")
- If you are unsure whether something is an Elden Ring entity, include it anyway

Return a JSON array of objects. Each object:
{
  "name": "exact entity name",
  "type": one of: boss | weapon | shield | armor | spell | talisman | ash_of_war | spirit_ash | npc | location | consumable | item
}

Return valid JSON only. No markdown fences. No explanation.`;

interface NamedEntity {
  name: string;
  type: string;
}

function parseEntities(raw: string): NamedEntity[] {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed.filter((e) => e?.name && e?.type);
  } catch { /* fall through */ }
  // Try to find array
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const arr = JSON.parse(match[0]);
      if (Array.isArray(arr)) return arr.filter((e) => e?.name && e?.type);
    } catch { /* fall through */ }
  }
  return [];
}

// ─── Processing ───────────────────────────────────────────────────────────────

async function processFile(
  filePath: string,
  db: ReturnType<typeof openDb>,
): Promise<{ newItems: number; matchedItems: number }> {
  const raw = await readFile(filePath, "utf8");
  const { title, body } = parseHeader(raw);
  const clean = stripTimestamps(body);
  const chunks = chunkText(clean);
  const fileName = basename(filePath);
  const displayTitle = title || fileName;

  console.log(`\n[names] ── ${fileName}`);
  console.log(`  title  : ${displayTitle}`);
  console.log(`  words  : ${clean.split(/\s+/).length.toLocaleString()}`);
  console.log(`  chunks : ${chunks.length}`);

  // Collect all entities across chunks, dedup by name (case-insensitive)
  const seen = new Map<string, NamedEntity>();

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    process.stdout.write(`  [chunk ${ci + 1}/${chunks.length}] calling LLM… `);

    if (DRY_RUN) { console.log("(dry-run)"); continue; }

    let entities: NamedEntity[] = [];
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const result = await chat(
          [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: `Passage:\n\n${chunk}` },
          ],
          { maxTokens: 2048, temperature: 0 },
        );
        entities = parseEntities(result ?? "");
        break;
      } catch (err: unknown) {
        const msg = String((err as Error).message ?? err);
        const retryable = /429|503|502|rate.?limit|too many/i.test(msg);
        if (retryable && attempt < MAX_RETRIES - 1) {
          const wait = RETRY_BASE_MS * Math.pow(2, attempt);
          process.stderr.write(`\n  [names] retryable error (attempt ${attempt + 1}), waiting ${wait / 1000}s: ${msg.slice(0, 80)}\n`);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        process.stderr.write(`\n  [names] LLM call failed: ${msg.slice(0, 120)}\n`);
        break;
      }
    }

    console.log(`${entities.length} entities`);

    for (const e of entities) {
      const key = e.name.toLowerCase().trim();
      if (key.length < 3) continue;
      if (!seen.has(key)) seen.set(key, e);
    }

    if (ci < chunks.length - 1) await new Promise((r) => setTimeout(r, CALL_DELAY_MS));
  }

  if (DRY_RUN) {
    console.log(`  (dry-run) would process ${chunks.length} chunks`);
    return { newItems: 0, matchedItems: 0 };
  }

  // Register new entities in the DB
  let newItems = 0;
  let matchedItems = 0;

  for (const [, entity] of seen) {
    const type = normaliseEntityType(entity.type);

    // Check if it already exists — reject if edit distance to matched name is small
    // (catches phonetic near-misses like "Ranala" -> "Rennala").
    const existing = findBestMatch(db, entity.name, type);
    if (existing && editDistance(entity.name, existing.name) <= 4) {
      matchedItems++;
      continue;
    }

    // Not found — create placeholder
    const slug = entity.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const id = `src:${type}:${slug}`;
    upsertItem(db, {
      id,
      entityType: type,
      name: entity.name,
      dlc: "base",
      extra: { source: fileName, extraction: "name_sweep" },
    });
    newItems++;
  }

  console.log(`  registered : ${newItems} new placeholders, ${matchedItems} already in DB`);
  return { newItems, matchedItems };
}

// ─── Exported entry point ────────────────────────────────────────────────────

export async function runPhase3Names(): Promise<void> {
  if (DRY_RUN) console.log("[names] DRY RUN — no DB writes, no LLM calls");

  const corpusDir = process.env.CORPUS_DIR ?? "corpus";
  const config = loadConfig();

  // Collect llm_lore files (name sweep processes the same set as lore)
  let allFiles: string[];
  try {
    allFiles = await readdir(corpusDir);
  } catch {
    console.warn(`[names] cannot read ${corpusDir}, skipping`);
    return;
  }

  let targets = allFiles
    .filter((f) => f.endsWith(".txt"))
    .filter((f) => {
      const route = routeFor(f, config);
      return route?.parse_mode === "llm_lore";
    })
    .map((f) => join(corpusDir, f));

  if (FILE_FILTER) {
    targets = targets.filter((f) =>
      basename(f).toLowerCase().includes(FILE_FILTER.toLowerCase()),
    );
    if (targets.length === 0) {
      // Search all corpus files for the filter
      targets = allFiles
        .filter((f) => f.toLowerCase().includes(FILE_FILTER.toLowerCase()) && f.endsWith(".txt"))
        .map((f) => join(corpusDir, f));
    }
  }

  if (targets.length === 0) {
    console.log(`[names] No files to process${FILE_FILTER ? ` matching "${FILE_FILTER}"` : ""}`);
    return;
  }

  console.log(`[names] Factual sweep — ${targets.length} file(s) via ${llmModel()}`);

  const db = openDb();
  let totalNew = 0;
  let totalMatched = 0;

  for (let i = 0; i < targets.length; i++) {
    const { newItems, matchedItems } = await processFile(targets[i], db);
    totalNew += newItems;
    totalMatched += matchedItems;
    if (i < targets.length - 1) await new Promise((r) => setTimeout(r, CALL_DELAY_MS));
  }

  const itemCount = db.prepare("SELECT COUNT(*) as n FROM items").get() as { n: number };
  console.log("\n[names] ── Summary ──────────────────────────────────────────");
  console.log(`[names] new placeholders   : ${totalNew}`);
  console.log(`[names] already in DB      : ${totalMatched}`);
  console.log(`[names] total items in DB  : ${itemCount.n}`);

  db.close();
}

// Allow direct invocation
if (process.argv[1]?.endsWith("phase3-names.ts") || process.argv[1]?.endsWith("phase3-names.js")) {
  runPhase3Names().catch((err) => { console.error("[names] Fatal:", err); process.exit(1); });
}
