// Corpus ingestion entry point. Phase 1 (deterministic) always runs. Phases 2/3
// (LLM) run only if LLM_API_KEY is set — otherwise they're skipped with a note,
// so the no-key path still produces location/tier annotations from structured
// transcripts.
import { runPhase1 } from "./phase1.js";
import { runPhase2 } from "./phase2-lore.js";
import { runPhase3Names } from "./phase3-names.js";
import { runPhase3Thematic } from "./phase3-thematic.js";

async function main(): Promise<void> {
  await runPhase1();
  if (!process.env.LLM_API_KEY) {
    console.log("[ingest] LLM_API_KEY unset — skipping phases 2/3 (lore/community). Phase 1 done.");
    return;
  }
  await runPhase2();
  await runPhase3Names();
  await runPhase3Thematic();
}

main().catch((err) => { console.error("[ingest] failed:", err); process.exit(1); });
