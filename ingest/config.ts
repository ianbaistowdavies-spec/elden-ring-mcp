// Corpus routing config. Externalises the FILE_ROUTING that was hardcoded in
// the private build. A user describes how their own transcript files should be
// parsed; nothing here references any specific video or creator.
import { readFileSync, existsSync } from "node:fs";

export type ParseMode = "chapter" | "number_inline" | "llm_lore" | "skip";

export interface RouteRule {
  pattern: string;            // case-insensitive regex matched against the filename
  parse_mode: ParseMode;
  annotation_kind: string;    // 'location' | 'tier_commentary' | 'lore_note' | 'community_opinion' | ...
  entity?: string;            // optional default entity_type hint
  source_kind?: string;       // free-form provenance label stored in extra_json
}

export interface CorpusConfig { routes: RouteRule[] }

export function loadConfig(path = "corpus.config.json"): CorpusConfig {
  if (!existsSync(path)) {
    throw new Error(`No ${path}. Copy corpus.config.example.json to corpus.config.json and edit it for your transcripts.`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as CorpusConfig;
}

export function routeFor(filename: string, config: CorpusConfig): RouteRule | undefined {
  return config.routes.find((r) => new RegExp(r.pattern, "i").test(filename));
}
