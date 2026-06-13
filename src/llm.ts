// Pluggable OpenAI-compatible chat client for the ingestion LLM phases (2/3).
// Phase 1 (deterministic parsing) needs none of this. Point LLM_BASE_URL at any
// OpenAI-compatible endpoint; the documented default is Groq's free tier.
//
//   LLM_BASE_URL  default https://api.groq.com/openai/v1
//   LLM_API_KEY   required for phases 2/3 (phase 1 runs without it)
//   LLM_MODEL     default openai/gpt-oss-120b
//   LLM_DELAY_MS  min ms between calls (free-tier RPM compliance), default 1500
//
// All env vars are read at call time (not cached at module load) so tests can
// set process.env before calling chat() without needing import-cache tricks.

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

export function llmModel(): string {
  return process.env.LLM_MODEL ?? "openai/gpt-oss-120b";
}

let lastCall = 0;
async function rateLimit(): Promise<void> {
  const delayMs = Number(process.env.LLM_DELAY_MS ?? "1500");
  const since = Date.now() - lastCall;
  if (since < delayMs) await new Promise((r) => setTimeout(r, delayMs - since));
  lastCall = Date.now();
}

export async function chat(
  messages: ChatMessage[],
  opts?: { maxTokens?: number; temperature?: number },
): Promise<string> {
  const apiKey = process.env.LLM_API_KEY ?? "";
  if (!apiKey) {
    throw new Error("LLM_API_KEY is required for ingestion phases 2/3. Set it, or run phase 1 (deterministic) only.");
  }
  const baseUrl = process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1";
  const model = llmModel();
  await rateLimit();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: opts?.maxTokens ?? 2000,
      temperature: opts?.temperature ?? 0.3,
    }),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data.choices?.[0]?.message?.content ?? "";
}
