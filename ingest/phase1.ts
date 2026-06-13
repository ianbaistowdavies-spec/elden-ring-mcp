// Corpus ingest — Phase 1 (deterministic, no LLM).
//
// Scans the corpus directory for .txt transcript files and writes annotations
// directly to the database. Routing is config-driven: copy
// corpus.config.example.json to corpus.config.json and describe how your
// transcript filenames map to parse modes and annotation kinds.
//
// parse_mode:
//   chapter        — "Chapter N: Item Name" headings + timecode-prefixed lines
//   number_inline  — "number N item name" inline cues (ranking-style transcripts)
//   llm_lore       — skipped in phase 1; handled by phase 2
//   skip           — ignored entirely
//
// Idempotent: upsertAnnotation() uses (item_id, kind, source) as PK so
// re-runs overwrite cleanly without duplicating rows.

import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  openDb,
  findBestMatch,
  upsertItem,
  upsertAnnotation,
} from "../src/db.js";
import type { AnnotationKind } from "../src/schema.js";
import { loadConfig, routeFor } from "./config.js";

// ─── Chapter-format parser ───────────────────────────────────────────────────

const TIMECODE_RE =
  /(\d+:\d+)(\d+\s+(?:seconds?|minutes?))(?:,\s*\d+\s+seconds?)?/g;
// Handles both [Music], [Applause], [__] and YouTube's &nbsp;-encoded blanks
const NOISE_TAGS_RE = /\[(?:Music|Applause|&nbsp;__&nbsp;|__+|_+)\]/gi;
const COLLAPSE_WS_RE = /\s+/g;

function cleanCaptionLine(line: string): string {
  let out = line.replace(TIMECODE_RE, " ");
  out = out.replace(NOISE_TAGS_RE, " ");
  return out.replace(COLLAPSE_WS_RE, " ").trim();
}

/**
 * Title-case an all-caps name (armor files shout everything).
 * Leaves mixed-case names alone.
 */
function titleCaseIfAllCaps(name: string): string {
  if (name !== name.toUpperCase() || !/[A-Z]{3,}/.test(name)) return name;
  return name
    .toLowerCase()
    .replace(/(^|[^A-Za-z'])(\w)/g, (_, pre, c) => pre + (c as string).toUpperCase())
    .replace(/\b(Of|The|And|To|In|For|A|An)\b/g, (m) => m.toLowerCase())
    .replace(/^./, (c) => c.toUpperCase());
}

// Spoken-number words used for the top picks in ranking videos. The reviewer
// switches from digits ("number 14") to words ("number nine"..."number one") for
// the final countdown, so rank extraction must understand both forms.
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

// "number 14" or "number nine" — digit or spelled-out word.
const RANK_CUE_RE =
  /\bnumber\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/gi;

function cueToRank(token: string): number | null {
  const n = /^\d+$/.test(token) ? parseInt(token, 10) : NUMBER_WORDS[token.toLowerCase()];
  return Number.isFinite(n) && n > 0 && n < 300 ? n : null;
}

/** First "number N" digit cue anywhere in the text (the original body cue). */
function firstDigitRankCue(text: string): number | null {
  const m = text.match(/\bnumber\s+(\d{1,3})\b/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return n > 0 && n < 300 ? n : null;
}

/** Last "number N" cue (digit or word) within the final `win` chars of text. */
function lastRankCueInTail(text: string, win = 120): number | null {
  const tail = text.slice(-win);
  let m: RegExpExecArray | null;
  let last: string | null = null;
  RANK_CUE_RE.lastIndex = 0;
  while ((m = RANK_CUE_RE.exec(tail)) !== null) last = m[1];
  return last ? cueToRank(last) : null;
}

function normaliseItemName(
  raw: string,
): { name: string; rank: number | null } {
  let name = raw.replace(/\s+/g, " ").trim();
  let rank: number | null = null;
  // "29 PELT OF RALVA" / "Number 39 Talisman of Lord's Bestowal" / "39. Foo"
  const rankPrefix = name.match(
    /^(?:number\s+)?(\d{1,3})(?:\/\d{1,3})?\s*[-:.]?\s+(.+)$/i,
  );
  if (rankPrefix) {
    const n = parseInt(rankPrefix[1], 10);
    if (n > 0 && n < 300) {
      rank = n;
      name = rankPrefix[2].trim();
    }
  }
  name = titleCaseIfAllCaps(name);
  return { name, rank };
}

interface ParsedEntry {
  rawTitle: string;
  itemName: string;
  rankInSource: number | null;
  body: string;
  chapterIndex: number;
}

export function parseChapterFormat(raw: string): ParsedEntry[] {
  const lines = raw.split(/\r?\n/);

  // Pass 1: collect raw chapters (heading + un-cleaned body text).
  // We keep the raw body around because the "number N" rank cue that
  // announces a chapter is often spoken at the *end of the previous chapter*,
  // just before the heading splits the transcript.
  interface RawChapter { index: number; title: string; rawBody: string }
  const chapters: RawChapter[] = [];
  let currentTitle: string | null = null;
  let currentIndex = 0;
  let currentBody: string[] = [];

  const flush = (): void => {
    if (!currentTitle) return;
    chapters.push({ index: currentIndex, title: currentTitle, rawBody: currentBody.join(" ") });
    currentTitle = null;
    currentBody = [];
  };

  for (const line of lines) {
    const m = line.match(/^Chapter\s+(\d+)\s*:\s*(.+?)\s*$/i);
    if (m) {
      flush();
      currentIndex = parseInt(m[1], 10);
      currentTitle = m[2];
    } else if (currentTitle) {
      currentBody.push(line);
    }
  }
  flush();

  // Pass 2: resolve name + rank per chapter.
  const entries: ParsedEntry[] = chapters.map((c, i) => {
    const cleaned = c.rawBody
      .split(/\r?\n/)
      .map(cleanCaptionLine)
      .filter((s) => s.length > 0)
      .join(" ")
      .replace(COLLAPSE_WS_RE, " ")
      .trim();
    const { name: itemName, rank: titleRank } = normaliseItemName(c.title);
    // Rank precedence:
    //   1. explicit "N. Name" / "number N Name" prefix on the heading.
    //   2. a "number N" *digit* cue inside this chapter's own body.
    //   3. the trailing "number N" cue at the *end of the previous chapter*
    //      (digit OR spelled-out word). Ranking videos announce the next item
    //      immediately before the chapter break, so the cue for THIS chapter's
    //      item lands in the prior chapter's body. Recovers top picks (ranks
    //      1-9) which reviewers speak as words ("number one"..."number nine").
    let rank = titleRank;
    if (rank == null) rank = firstDigitRankCue(c.rawBody);
    if (rank == null && i > 0) rank = lastRankCueInTail(chapters[i - 1].rawBody);
    return {
      rawTitle: c.title,
      itemName,
      rankInSource: rank,
      body: cleaned,
      chapterIndex: c.index,
    };
  });

  // Drop obvious intro/outro chapters and empty bodies
  return entries.filter((e) => {
    if (
      /^(?:intro|begin!?|outro|conclusion|final thoughts|wrap[\s-]?up|next video|closing|thanks for watching|like and subscribe)\??$/i.test(
        e.itemName,
      )
    )
      return false;
    if (e.body.length < 30) return false;
    return true;
  });
}

// ─── Number-inline parser ────────────────────────────────────────────────────

// Words that signal we've left the item name and entered the commentary prose.
// Checked against each word after "number N [the]"; we stop name capture there.
const PROSE_STOPS = new Set([
  "i", "this", "these", "it", "is", "was", "are", "were", "can", "will",
  "would", "should", "has", "have", "had", "he", "she", "they", "you", "we",
  "so", "but", "if", "and", "let", "just", "what", "now", "oh", "well",
  "okay", "honestly", "basically", "literally",
]);

/**
 * Extract an item name from the text immediately following "number N".
 * Strips a leading "the"; takes up to 5 words, stopping at prose indicators.
 */
function extractInlineName(segment: string): string {
  // Strip leading "number N [,] [the]"
  const after = segment
    .replace(/^number\s+\d+\s*,?\s*/i, "")
    .replace(/^the\s+/i, "")
    .trim();
  const words = after.split(/\s+/);
  const nameWords: string[] = [];
  for (const w of words.slice(0, 6)) {
    const clean = w.replace(/[^A-Za-z0-9']/g, "").toLowerCase();
    if (nameWords.length > 0 && PROSE_STOPS.has(clean)) break;
    if (!clean) continue;
    nameWords.push(w.replace(/[.!?,]+$/, ""));
  }
  // Title-case the result (yt-dlp transcripts are often all-lowercase)
  return nameWords
    .join(" ")
    .replace(/(^|\s)\S/g, (c) => c.toUpperCase())
    .trim();
}

function cleanInlineText(text: string): string {
  return text
    .replace(NOISE_TAGS_RE, " ")
    .replace(COLLAPSE_WS_RE, " ")
    .trim();
}

export function parseNumberInlineFormat(raw: string): ParsedEntry[] {
  // Split text at every "number N" occurrence. These files typically count
  // DOWN from worst (highest number) to best (1).
  const NUMBER_RE = /\bnumber\s+(\d{1,3})\b/gi;
  const positions: Array<{ index: number; rank: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = NUMBER_RE.exec(raw)) !== null) {
    const rank = parseInt(m[1], 10);
    if (rank > 0 && rank < 300) {
      positions.push({ index: m.index, rank });
    }
  }

  if (positions.length === 0) return [];

  const entries: ParsedEntry[] = [];
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i].index;
    const end = positions[i + 1]?.index ?? raw.length;
    const segment = raw.slice(start, end);
    const rank = positions[i].rank;

    const itemName = extractInlineName(segment);
    if (!itemName || itemName.length < 2) continue;

    const body = cleanInlineText(segment);
    if (body.length < 30) continue;

    entries.push({
      rawTitle: segment.slice(0, 80).replace(/\s+/g, " ").trim(),
      itemName,
      rankInSource: rank,
      body,
      chapterIndex: i + 1,
    });
  }
  return entries;
}

// ─── Slug helper (for placeholder IDs) ──────────────────────────────────────

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// ─── Exported entry point ────────────────────────────────────────────────────

export async function runPhase1(): Promise<void> {
  const corpusDir = process.env.CORPUS_DIR ?? "corpus";
  const config = loadConfig();
  const db = openDb();

  let totalAnnotations = 0;
  let totalPlaceholders = 0;
  let llmLoreCount = 0;
  let skipCount = 0;
  const unmatchedSamples: string[] = [];

  // Collect all .txt files in the corpus directory
  let files: string[];
  try {
    files = await readdir(corpusDir);
  } catch (err) {
    console.warn(`[phase1] cannot read corpus dir ${corpusDir}: ${(err as Error).message}`);
    db.close();
    return;
  }

  const txtFiles = files.filter((f) => f.endsWith(".txt"));
  console.log(`[phase1] found ${txtFiles.length} .txt files in ${corpusDir}`);

  // Read all file contents (async I/O outside the transaction)
  const batch: Array<{ fname: string; raw: string }> = [];
  for (const fname of txtFiles) {
    const path = join(corpusDir, fname);
    try {
      const raw = await readFile(path, "utf8");
      batch.push({ fname, raw });
    } catch (err) {
      console.warn(`[phase1] cannot read ${path}: ${(err as Error).message}`);
    }
  }

  const tx = db.transaction(
    (items: Array<{ fname: string; raw: string }>) => {
      for (const { fname, raw } of items) {
        const route = routeFor(fname, config);

        if (!route) {
          console.warn(`[phase1] UNROUTED — no pattern matched: ${fname}`);
          continue;
        }

        const source = basename(fname);

        if (route.parse_mode === "skip") {
          skipCount++;
          console.log(`[phase1] SKIP  ${fname}`);
          continue;
        }

        if (route.parse_mode === "llm_lore") {
          llmLoreCount++;
          console.log(`[phase1] LLM_LORE (phase 2 pass) — ${fname}`);
          continue;
        }

        const entity = route.entity ?? "";
        const annotationKind = route.annotation_kind as AnnotationKind;
        const sourceKind = route.source_kind ?? "";

        // Parse entries
        const entries =
          route.parse_mode === "chapter"
            ? parseChapterFormat(raw)
            : parseNumberInlineFormat(raw);

        if (entries.length === 0) {
          console.warn(`[phase1] 0 entries from ${fname} — check parse mode or file format`);
          continue;
        }

        let fileAnnotations = 0;
        let filePlaceholders = 0;

        for (const entry of entries) {
          // Fuzzy-match against DB (entity type scoped)
          let match = findBestMatch(db, entry.itemName, entity);

          if (!match) {
            // Create a minimal placeholder so the annotation has a home
            const id = `src:${entity}:${slugify(entry.itemName)}`;
            upsertItem(db, {
              id,
              entityType: entity,
              name: entry.itemName,
              dlc: "sote", // most new content is DLC
            });
            match = { id, entityType: entity, name: entry.itemName, dlc: "sote" };
            filePlaceholders++;
            if (unmatchedSamples.length < 20) {
              unmatchedSamples.push(`${entity}: ${entry.itemName} (from ${fname})`);
            }
          }

          upsertAnnotation(db, {
            itemId: match.id,
            kind: annotationKind,
            source,
            rankInSource: entry.rankInSource ?? undefined,
            body: entry.body,
            extra: {
              raw_title: entry.rawTitle,
              chapter_index: entry.chapterIndex,
              source_kind: sourceKind,
              parsed_item_name: entry.itemName,
            },
          });
          fileAnnotations++;
        }

        totalAnnotations += fileAnnotations;
        totalPlaceholders += filePlaceholders;
        console.log(
          `[phase1] OK    ${fname}: ${fileAnnotations} annotations` +
            (filePlaceholders > 0 ? `, ${filePlaceholders} placeholders` : ""),
        );
      }
    },
  );

  tx(batch);

  // Summary
  console.log("");
  console.log(`[phase1] ── Summary ──────────────────────────────────────────`);
  console.log(`[phase1] annotations written : ${totalAnnotations}`);
  console.log(`[phase1] placeholder items   : ${totalPlaceholders}`);
  console.log(`[phase1] llm_lore files      : ${llmLoreCount} (lore — phase 2 pending)`);
  console.log(`[phase1] skipped files       : ${skipCount}`);

  const annCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM item_annotations`).get() as { n: number }
  ).n;
  const itemCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM items`).get() as { n: number }
  ).n;
  const placeholderCount = (
    db.prepare(
      `SELECT COUNT(*) AS n FROM items WHERE id LIKE 'src:%' OR id LIKE 'sote-src:%'`,
    ).get() as { n: number }
  ).n;
  console.log(`[phase1] DB totals: ${annCount} annotations, ${itemCount} items (${placeholderCount} placeholders)`);

  if (unmatchedSamples.length > 0) {
    console.log(`[phase1] sample unmatched (first 20 — got placeholder rows):`);
    for (const s of unmatchedSamples) console.log(`    - ${s}`);
  }

  db.close();
}
