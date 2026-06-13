// Corpus ingest — Phase 3b (thematic/community opinion extraction).
//
// Extracts sourced community opinions, consensus views, and cultural etiquette
// from transcript files and writes them as kind='community_opinion' annotations.
//
// This is Phase 3b of the ingest pipeline. Unlike lore extraction (Phase 2),
// which asks "what does this entity DO / mean in the lore?", this sweep asks:
//   "What does the community FEEL / BELIEVE / DO regarding this entity?"
//
// The result is a sourced opinion layer that can be surfaced as:
//   "The community vibe on X is..." or "There's an unwritten rule about Y..."
// without asserting it as authoritative fact.
//
// Entity anchoring:
//   - Opinions about specific entities attach to that item_id (matched or placeholder)
//   - Abstract etiquette / meta rules get a concept placeholder:
//     src:concept:<slug> — e.g. src:concept:pvp-etiquette, src:concept:co-op-etiquette
//
// Idempotent: (item_id, kind, source) is the annotation PK.
//
// Usage:
//   npx tsx --env-file-if-exists=.env ingest/run.ts      (all phases)
//   npx tsx --env-file-if-exists=.env ingest/phase3-thematic.ts --dry-run
//   npx tsx --env-file-if-exists=.env ingest/phase3-thematic.ts --file "Unwritten Rules"

import { readFile, readdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { openDb, findBestMatch, upsertItem, upsertAnnotation } from "../src/db.js";
import { chat, llmModel } from "../src/llm.js";
import { loadConfig, routeFor } from "./config.js";

// ─── Config ───────────────────────────────────────────────────────────────────

const CHUNK_WORDS = 1500;
const OVERLAP_WORDS = 200;
const CALL_DELAY_MS = 2000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 8_000;
const MIN_OPINION_CHARS = 50;

const DRY_RUN = process.argv.includes("--dry-run");
const FILE_FILTER = process.argv.includes("--file")
  ? process.argv[process.argv.indexOf("--file") + 1]
  : null;

// ─── Types ────────────────────────────────────────────────────────────────────

interface RawOpinion {
  entity_name: string;
  entity_type: string;
  opinion: string;
  scope: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const KNOWN_ENTITY_TYPES = new Set([
  "weapon", "shield", "armor", "spell", "talisman", "ash_of_war",
  "spirit_ash", "boss", "npc", "location", "consumable", "item",
  "class", "ammo", "concept",
]);

function normaliseEntityType(raw: string | undefined | null): string {
  if (!raw) return "concept";
  const s = raw.toLowerCase().trim()
    .replace(/\bsorcery\b/, "spell")
    .replace(/\bincantation\b/, "spell")
    .replace(/\bskill\b/, "ash_of_war")
    .replace(/\bspirit summon\b/, "spirit_ash")
    .replace(/\barea|region\b/, "location")
    .replace(/\betiquette|rule|mechanic|meta\b/, "concept");
  return KNOWN_ENTITY_TYPES.has(s) ? s : "concept";
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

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

function parseHeader(text: string): { title: string; channel: string; body: string } {
  const lines = text.split("\n");
  let title = "";
  let channel = "";
  let bodyStart = 0;
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const m = lines[i].trim().match(/^(Title|Name|Channel)\s*:\s*(.+)/i);
    if (m) {
      const key = m[1].toLowerCase();
      if (key === "title" || key === "name") title = m[2].trim();
      else if (key === "channel") channel = m[2].trim();
      bodyStart = i + 1;
    }
  }
  return { title, channel, body: lines.slice(bodyStart).join("\n") };
}

// ─── LLM prompt ───────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are extracting community opinion data from Elden Ring video transcripts. Your goal is to identify what the Elden Ring player community generally feels, believes, or does regarding specific game entities or situations.

You are NOT extracting lore facts or item stats. You are extracting OPINIONS — community consensus, unwritten rules, player sentiment, cultural norms, memes, or shared feelings about the game.

For each opinion or sentiment you identify, return an object with:
{
  "entity_name": "the entity or concept the opinion is about — use the game name if specific (e.g. 'Malenia'), or a short descriptive label for abstract rules (e.g. 'co-op etiquette', 'message culture', 'parrying etiquette')",
  "entity_type": one of: boss | weapon | shield | armor | spell | talisman | ash_of_war | spirit_ash | npc | location | consumable | item | concept,
  "opinion": "a 1-3 sentence sourced description of the community view, written as an observation (e.g. 'Players widely consider Malenia to be the hardest boss in the game, and many see her as a test of personal skill rather than a build challenge.')",
  "scope": one of: community_consensus | creator_opinion | minority_view
}

Guidelines:
- "community_consensus" = widely held view, unwritten rule, or near-universal sentiment
- "creator_opinion" = the video creator's personal view, clearly expressed
- "minority_view" = a view held by some but contested
- Write opinions as sourced observations, not as facts: 'Players tend to...', 'The community often...', 'It is widely considered...', 'Many players feel...'
- Abstract rules without a specific entity are fine — use entity_type "concept"
- Skip generic observations with no community-opinion content

Return a JSON array. Valid JSON only, no markdown fences, no explanation outside the array.`;

function parseOpinions(raw: string): RawOpinion[] {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed.filter((o) => o?.entity_name && o?.opinion);
  } catch { /* fall through */ }
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const arr = JSON.parse(match[0]);
      if (Array.isArray(arr)) return arr.filter((o) => o?.entity_name && o?.opinion);
    } catch {
      // Try strategy: drop last incomplete item
      const lastBrace = match[0].lastIndexOf("}");
      if (lastBrace > 0) {
        try {
          const truncated = match[0].slice(0, lastBrace + 1) + "]";
          const arr = JSON.parse(truncated);
          if (Array.isArray(arr)) return arr.filter((o) => o?.entity_name && o?.opinion);
        } catch { /* give up */ }
      }
    }
  }
  return [];
}

// ─── Processing ───────────────────────────────────────────────────────────────

async function processFile(
  filePath: string,
  db: ReturnType<typeof openDb>,
): Promise<{ written: number; newPlaceholders: number }> {
  const raw = await readFile(filePath, "utf8");
  const { title, channel, body } = parseHeader(raw);
  const fileName = basename(filePath);
  const displayTitle = title || fileName;
  const clean = stripTimestamps(body);
  const chunks = chunkText(clean);

  console.log(`\n[thematic] ── ${fileName}`);
  console.log(`  title   : ${displayTitle}`);
  console.log(`  channel : ${channel || "(no header)"}`);
  console.log(`  words   : ${clean.split(/\s+/).length.toLocaleString()}`);
  console.log(`  chunks  : ${chunks.length}`);

  // Collect opinions; dedup by entity_name (keep longest opinion)
  const byEntity = new Map<string, RawOpinion>();

  for (let ci = 0; ci < chunks.length; ci++) {
    process.stdout.write(`  [chunk ${ci + 1}/${chunks.length}] calling LLM… `);

    if (DRY_RUN) { console.log("(dry-run)"); continue; }

    let opinions: RawOpinion[] = [];
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const result = await chat(
          [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: `Transcript passage from "${displayTitle}" (${channel}):\n\n${chunks[ci]}` },
          ],
          { maxTokens: 2048, temperature: 0.2 },
        );
        opinions = parseOpinions(result ?? "");
        break;
      } catch (err: unknown) {
        const msg = String((err as Error).message ?? err);
        const retryable = /429|503|502|rate.?limit|too many/i.test(msg);
        if (retryable && attempt < MAX_RETRIES - 1) {
          const wait = RETRY_BASE_MS * Math.pow(2, attempt);
          process.stderr.write(`\n  [thematic] retryable (attempt ${attempt + 1}), waiting ${wait / 1000}s\n`);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        process.stderr.write(`\n  [thematic] LLM call failed: ${msg.slice(0, 120)}\n`);
        break;
      }
    }

    console.log(`${opinions.length} opinions`);

    for (const op of opinions) {
      if (!op.opinion || op.opinion.length < MIN_OPINION_CHARS) continue;
      const key = op.entity_name.toLowerCase().trim();
      const existing = byEntity.get(key);
      if (!existing || op.opinion.length > existing.opinion.length) {
        byEntity.set(key, op);
      }
    }

    if (ci < chunks.length - 1) await new Promise((r) => setTimeout(r, CALL_DELAY_MS));
  }

  if (DRY_RUN) {
    console.log(`  (dry-run) would process ${chunks.length} chunks`);
    return { written: 0, newPlaceholders: 0 };
  }

  // Write to DB
  let written = 0;
  let newPlaceholders = 0;

  for (const [, op] of byEntity) {
    const type = normaliseEntityType(op.entity_type);

    // Find or create item. Attach the opinion only on a HIGH-CONFIDENCE match
    // (exact or prefix) — for community opinions, mis-attaching to a loose
    // substring match is worse than creating a typed placeholder. (The private
    // build gated on a fuzzy-match score >= 80; findBestMatch here carries no
    // score, so we apply the equivalent exact/prefix guard.)
    let itemId: string;
    const match = findBestMatch(db, op.entity_name, type);
    const wanted = op.entity_name.toLowerCase();
    const isGoodMatch =
      !!match &&
      (match.name.toLowerCase() === wanted ||
        match.name.toLowerCase().startsWith(wanted));

    if (isGoodMatch) {
      itemId = match!.id;
    } else {
      // Create placeholder
      const slug = slugify(op.entity_name);
      itemId = `src:${type}:${slug}`;
      upsertItem(db, {
        id: itemId,
        entityType: type,
        name: op.entity_name,
        dlc: "base",
        extra: { source: fileName, extraction: "thematic_sweep" },
      });
      newPlaceholders++;
    }

    upsertAnnotation(db, {
      itemId,
      kind: "community_opinion",
      source: fileName,
      body: op.opinion,
      extra: {
        scope: op.scope ?? "creator_opinion",
        channel,
        video_title: displayTitle,
        entity_name: op.entity_name,
      },
    });
    written++;
  }

  console.log(`  DB: ${written} opinions written, ${newPlaceholders} new placeholders`);
  return { written, newPlaceholders };
}

// ─── Exported entry point ────────────────────────────────────────────────────

export async function runPhase3Thematic(): Promise<void> {
  if (DRY_RUN) console.log("[thematic] DRY RUN — no DB writes, no LLM calls");

  const corpusDir = process.env.CORPUS_DIR ?? "corpus";
  const config = loadConfig();

  let allFiles: string[];
  try {
    allFiles = await readdir(corpusDir);
  } catch {
    console.warn(`[thematic] cannot read ${corpusDir}, skipping`);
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
  }

  if (targets.length === 0) {
    console.log(`[thematic] No files to process${FILE_FILTER ? ` matching "${FILE_FILTER}"` : ""}`);
    return;
  }

  console.log(`[thematic] Thematic sweep — ${targets.length} file(s) via ${llmModel()}`);
  console.log(`[thematic] Writing kind='community_opinion' annotations\n`);

  const db = openDb();
  let totalWritten = 0;
  let totalPlaceholders = 0;

  for (let i = 0; i < targets.length; i++) {
    const { written, newPlaceholders } = await processFile(targets[i], db);
    totalWritten += written;
    totalPlaceholders += newPlaceholders;
    if (i < targets.length - 1) await new Promise((r) => setTimeout(r, CALL_DELAY_MS));
  }

  const opinionCount = db
    .prepare("SELECT COUNT(*) as n FROM item_annotations WHERE kind='community_opinion'")
    .get() as { n: number };

  console.log("\n[thematic] ── Summary ──────────────────────────────────────────");
  console.log(`[thematic] opinions written     : ${totalWritten}`);
  console.log(`[thematic] new placeholders     : ${totalPlaceholders}`);
  console.log(`[thematic] community_opinion total in DB : ${opinionCount.n}`);

  db.close();
}

// Allow direct invocation
if (process.argv[1]?.endsWith("phase3-thematic.ts") || process.argv[1]?.endsWith("phase3-thematic.js")) {
  runPhase3Thematic().catch((err) => { console.error("[thematic] Fatal:", err); process.exit(1); });
}
