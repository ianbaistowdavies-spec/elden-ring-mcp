// Elden Ring MCP server. Stdio transport. Tools below are exposed to any MCP
// client (Claude Desktop, Claude Code, Anthropic SDK with the MCP connector)
// that spawns this process. Backed by data/elden-ring.db (ELDEN_RING_DB env
// to override). Run `npm run bootstrap` then `npm run load-sote` to populate.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  openDb,
  findByName,
  findBestMatch,
  getById,
  searchWeapons,
  listCategories,
  compareItems,
  getAnnotations,
} from "./db.js";
import type { Item, Annotation } from "./schema.js";

const db = openDb();

function summariseItem(it: Item): string {
  const lines: string[] = [`${it.name} (${it.category ?? it.entityType})  [${it.dlc}]`];
  if (it.weight != null) lines.push(`Weight: ${it.weight}`);
  if (it.attack?.length) {
    const ap = it.attack.filter((a) => a.amount > 0)
      .map((a) => `${a.name} ${a.amount}`).join(", ");
    if (ap) lines.push(`Attack: ${ap}`);
  }
  if (it.requirements?.length) {
    lines.push(`Requires: ${it.requirements.map((r) => `${r.name} ${r.amount}`).join(", ")}`);
  }
  if (it.scaling?.length) {
    lines.push(`Scaling: ${it.scaling.map((s) => `${s.name} ${s.scaling}`).join(", ")}`);
  }
  if (it.costFp != null) lines.push(`FP cost: ${it.costFp}`);
  if (it.slotsUsed != null) lines.push(`Memory slots: ${it.slotsUsed}`);
  if (it.effect) lines.push(`Effect: ${it.effect}`);
  if (it.moveset) lines.push(`Moveset: ${it.moveset}`);
  if (it.description) lines.push(`\n${it.description}`);
  lines.push(`(id: ${it.id})`);
  return lines.join("\n");
}

const server = new McpServer({
  name: "elden-ring",
  version: "0.1.0",
});

server.registerTool(
  "lookup_item",
  {
    description:
      "Look up any Elden Ring item by name across all entity types (weapons, armor, spells, talismans, ashes, shields, spirits, bosses, locations, npcs). Fuzzy match; returns up to 10 matches with full stats. Use this when the user names a specific item, weapon, spell, talisman, boss, or location.",
    inputSchema: { name: z.string().describe("Item name to search for (case-insensitive, partial OK)") },
  },
  async ({ name }) => {
    const hits = findByName(db, name, 10);
    if (hits.length === 0) {
      return { content: [{ type: "text", text: `No matches for "${name}".` }] };
    }
    const text = hits.map(summariseItem).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "search_weapons",
  {
    description:
      "Search weapons by filters. Use this for 'what weapons can I wield with my stats' or 'show me strength-scaling colossal weapons in the DLC' style queries. All filters optional; combine freely.",
    inputSchema: {
      category: z.string().optional().describe("Weapon category, e.g. 'Greatsword', 'Katana', 'Colossal Weapon', 'Backhand Blade', 'Great Katana'"),
      dlc: z.enum(["base", "sote"]).optional().describe("'base' = original Elden Ring, 'sote' = Shadow of the Erdtree DLC"),
      scaling: z.enum(["Str", "Dex", "Int", "Fai", "Arc"]).optional().describe("Primary scaling attribute (matches weapons with C grade or better in this stat)"),
      max_str: z.number().int().optional().describe("Player's current Strength — filters to weapons whose Str requirement is at or below this"),
      max_dex: z.number().int().optional(),
      max_int: z.number().int().optional(),
      max_fai: z.number().int().optional(),
      max_arc: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
  },
  async (args) => {
    const items = searchWeapons(db, {
      category: args.category,
      dlc: args.dlc,
      scaling: args.scaling,
      maxStr: args.max_str,
      maxDex: args.max_dex,
      maxInt: args.max_int,
      maxFai: args.max_fai,
      maxArc: args.max_arc,
      limit: args.limit ?? 20,
    });
    if (items.length === 0) {
      return { content: [{ type: "text", text: "No weapons match those filters." }] };
    }
    const text = `Found ${items.length} weapons:\n\n` + items.map(summariseItem).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "get_item_details",
  {
    description: "Get the full record for an item by its id (e.g. from a previous lookup_item or search_weapons result).",
    inputSchema: { id: z.string() },
  },
  async ({ id }) => {
    const it = getById(db, id);
    if (!it) return { content: [{ type: "text", text: `No item with id "${id}".` }] };
    return { content: [{ type: "text", text: summariseItem(it) }] };
  },
);

server.registerTool(
  "compare_items",
  {
    description: "Side-by-side comparison of multiple items by id. Useful for 'which is better, X or Y'.",
    inputSchema: { ids: z.array(z.string()).min(2).max(6) },
  },
  async ({ ids }) => {
    const items = compareItems(db, ids);
    if (items.length === 0) {
      return { content: [{ type: "text", text: "No items found for those ids." }] };
    }
    return { content: [{ type: "text", text: items.map(summariseItem).join("\n\n———\n\n") }] };
  },
);

function formatAnn(label: string, ann: Annotation): string {
  const parts = [`${label} — source: ${ann.source}`];
  if (ann.rankInSource != null) parts.push(`Reviewer's rank: ${ann.rankInSource}`);
  parts.push("", ann.body);
  return parts.join("\n");
}

server.registerTool(
  "get_location",
  {
    description:
      "Returns the in-game location/acquisition prose for a Shadow of the Erdtree talisman or sorcery. Sourced from community walkthrough videos. Use this when the user asks where to find something.",
    inputSchema: {
      name: z.string(),
      entity_type: z.enum(["talisman", "spell", "weapon", "armor"]).optional(),
    },
  },
  async ({ name, entity_type }) => {
    const match = findBestMatch(db, name, entity_type);
    if (!match) return { content: [{ type: "text", text: `No item matched "${name}".` }] };
    const anns = getAnnotations(db, match.id, "location");
    if (anns.length === 0) {
      return { content: [{ type: "text", text: `Found ${match.name} (${match.entityType}), but no location guide is on file.` }] };
    }
    const text = `${match.name} (${match.entityType}) — location:\n\n` +
      anns.map((a) => formatAnn("Location guide", a)).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "get_catalyst_scaling",
  {
    description:
      "Returns structured scaling data for a Glintstone Staff or Sacred Seal — Smithbox-extracted from the game (authoritative). Use for 'best staff for my build' questions.",
    inputSchema: { name: z.string() },
  },
  async ({ name }) => {
    const match = findBestMatch(db, name, "weapon");
    if (!match) return { content: [{ type: "text", text: `No catalyst matched "${name}".` }] };
    const anns = getAnnotations(db, match.id, "catalyst_scaling");
    if (anns.length === 0) {
      return { content: [{ type: "text", text: `Found ${match.name} but no catalyst scaling data on file.` }] };
    }
    const text = anns.map((a) => formatAnn("Catalyst scaling", a)).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "get_tier_take",
  {
    description:
      "Returns one community reviewer's tier-list ranking + commentary for a SotE DLC weapon, talisman, armour or spell. OPINION, not canon — frame the answer accordingly and attribute the source.",
    inputSchema: {
      name: z.string(),
      entity_type: z.enum(["talisman", "spell", "weapon", "armor"]).optional(),
    },
  },
  async ({ name, entity_type }) => {
    const match = findBestMatch(db, name, entity_type);
    if (!match) return { content: [{ type: "text", text: `No item matched "${name}".` }] };
    const anns = getAnnotations(db, match.id, "tier_commentary");
    if (anns.length === 0) {
      return { content: [{ type: "text", text: `Found ${match.name} (${match.entityType}), but no tier-list commentary is on file.` }] };
    }
    const text = `${match.name} (${match.entityType}) — community tier take (opinion, not canon):\n\n` +
      anns.map((a) => formatAnn("Tier list", a)).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "get_community_vibe",
  {
    description:
      "Returns sourced community opinions, consensus, or etiquette notes for an Elden Ring entity or concept. Covers items, bosses, mechanics, unwritten rules, and community sentiment. Each result includes scope (community_consensus | creator_opinion | minority_view) and source channel. Always attribute as 'the community vibe on X is…' — not your own knowledge. If no entry is found, say so rather than guessing.",
    inputSchema: {
      name: z.string().describe("Entity or concept name (e.g. 'Malenia', 'fingerprint shield', 'invasion etiquette')"),
      entity_type: z.enum(["talisman", "spell", "weapon", "armor", "boss", "npc", "location", "spirit_ash", "ash_of_war", "concept"]).optional()
        .describe("Optional — narrow the match if the name is ambiguous"),
    },
  },
  async ({ name, entity_type }) => {
    let match = findBestMatch(db, name, entity_type);
    if (!match) match = findBestMatch(db, name); // fallback without type constraint
    if (!match) return { content: [{ type: "text", text: `No item or concept matched "${name}".` }] };
    const anns = getAnnotations(db, match.id, "community_opinion");
    if (anns.length === 0) {
      return { content: [{ type: "text", text: `Found ${match.name} (${match.entityType}), but no community opinions are on file yet.` }] };
    }
    const text =
      `${match.name} (${match.entityType}) — community vibe (sourced opinions, not canon):\n\n` +
      anns
        .map((a) => {
          const extra = a.extra as Record<string, unknown> | null;
          const scope = (extra?.scope as string) ?? "community_consensus";
          const channel = (extra?.channel as string) ?? a.source;
          return `[${scope} · ${channel}]\n${a.body}`;
        })
        .join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "get_lore",
  {
    description:
      "Returns sourced lore notes (narrative backstory, significance, relationships, cosmological role) for an Elden Ring entity, drawn from whatever lore corpus has been ingested (see the project README — none ships by default). Each note carries its source for attribution. Use when the user asks about the story, background, or lore significance of a boss, character, faction, location, or concept. Not a stats tool — use get_item_details for numbers.",
    inputSchema: {
      name: z.string().describe("Entity name (e.g. 'Marika', 'Erdtree', 'Ranni', 'Frenzied Flame')"),
      entity_type: z.enum(["boss", "npc", "location", "spell", "weapon", "talisman", "armor", "concept", "faction"]).optional()
        .describe("Optional — narrow the match if the name is ambiguous"),
    },
  },
  async ({ name, entity_type }) => {
    let match = findBestMatch(db, name, entity_type);
    if (!match) match = findBestMatch(db, name); // fallback without type
    if (!match) return { content: [{ type: "text", text: `No entity matched "${name}".` }] };
    const anns = getAnnotations(db, match.id, "lore_note");
    if (anns.length === 0) {
      return { content: [{ type: "text", text: `Found ${match.name} (${match.entityType}), but no lore notes are on file. Try lookup_item for game stats.` }] };
    }
    // Multiple sources may have notes for the same entity — deduplicate by body prefix
    const seen = new Set<string>();
    const unique = anns.filter((a) => {
      const key = a.body.slice(0, 80);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const text =
      `${match.name} (${match.entityType}) — lore (sourced from video transcripts):\n\n` +
      unique.map((a) => `[source: ${a.source}]\n${a.body}`).join("\n\n———\n\n");
    return { content: [{ type: "text", text }] };
  },
);

server.registerTool(
  "list_categories",
  {
    description: "List all distinct category values present for a given entity_type. Useful for discovering what 'category' filter values are valid before calling search_weapons.",
    inputSchema: { entity_type: z.string().describe("e.g. 'weapon', 'armor', 'spell', 'talisman', 'shield', 'spirit', 'ash', 'item', 'boss', 'location', 'npc', 'creature', 'class', 'ammo'") },
  },
  async ({ entity_type }) => {
    const cats = listCategories(db, entity_type);
    return { content: [{ type: "text", text: cats.length > 0 ? cats.join("\n") : `No categories for entity_type "${entity_type}".` }] };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // McpServer.connect resolves when the transport closes; stdin closing ends the process.
}

main().catch((err) => {
  console.error("[elden-ring-mcp] fatal:", err);
  process.exit(1);
});
