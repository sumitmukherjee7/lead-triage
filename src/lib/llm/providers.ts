import "server-only";

export type ProviderId = "groq" | "cerebras" | "gemini" | "openrouter";

export interface ProviderSpec {
  id: ProviderId;
  label: string;
  /** OpenAI-compatible base URL (all four providers expose /chat/completions). */
  baseUrl: string;
  keyEnv: string;
  /** Used when LLM_CHAIN is not set: first model of every keyed provider, then the rest. */
  defaultModels: string[];
  /** Requests/minute we allow ourselves per model — deliberately below each free-tier cap. */
  rpm: number;
}

// Model IDs verified against each provider in Dec 2026: Groq retired its Llama 3.x
// models in Aug 2026, Google returns 404 for gemini-2.5-flash-lite on new keys, and
// OpenRouter's free catalogue no longer lists Llama 3.3. Override with LLM_CHAIN.
export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  groq: {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    defaultModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
    rpm: 25, // free tier: 30 RPM per model
  },
  cerebras: {
    id: "cerebras",
    label: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    keyEnv: "CEREBRAS_API_KEY",
    defaultModels: ["gpt-oss-120b"],
    rpm: 4, // trial keys: 5 RPM
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyEnv: "GEMINI_API_KEY",
    // Pinned model first; the "-latest" alias keeps working when a pinned version is retired.
    defaultModels: ["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
    rpm: 10, // free tier: ~15 RPM for flash-lite models
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    defaultModels: ["google/gemma-4-31b-it:free"],
    rpm: 12, // free models: 20 RPM and a small daily cap, so it is the last resort
  },
};

/**
 * Optional, provider-specific request fields. Reasoning models get a low
 * reasoning effort: extraction does not need long deliberation, and it keeps
 * latency and token usage (which counts against free-tier TPM) down. If a
 * provider rejects one of these fields, the client retries without them.
 */
export function requestExtras(entry: Pick<ChainEntry, "provider" | "model">): Record<string, unknown> {
  if ((entry.provider.id === "groq" || entry.provider.id === "cerebras") && /gpt-oss/.test(entry.model)) {
    return { reasoning_effort: "low" };
  }
  return {};
}

// Gemini ahead of Cerebras: Cerebras keys are time-limited trials with a 5 RPM cap.
const DEFAULT_ORDER: ProviderId[] = ["groq", "gemini", "cerebras", "openrouter"];

export interface ChainEntry {
  provider: ProviderSpec;
  model: string;
  apiKey: string;
  /** "provider:model" — used for logs and the rate-limit bucket key. */
  name: string;
}

/**
 * Builds the ordered failover chain. `LLM_CHAIN` (e.g.
 * "groq:openai/gpt-oss-120b,gemini:gemini-3.5-flash-lite,cerebras:gpt-oss-120b")
 * overrides the default; entries whose API key is missing are dropped.
 * Default order: each keyed provider's primary model first (so a provider-wide
 * outage fails over quickly), then their secondary models.
 */
export function getLlmChain(env: Record<string, string | undefined> = process.env): ChainEntry[] {
  const keyFor = (id: ProviderId) => env[PROVIDERS[id].keyEnv]?.trim() || "";
  const entries: ChainEntry[] = [];
  const push = (id: ProviderId, model: string) => {
    const apiKey = keyFor(id);
    const name = `${id}:${model}`;
    if (apiKey && model && !entries.some((e) => e.name === name)) {
      entries.push({ provider: PROVIDERS[id], model, apiKey, name });
    }
  };

  const configured = env.LLM_CHAIN?.trim();
  if (configured) {
    for (const part of configured.split(",")) {
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const id = part.slice(0, idx).trim().toLowerCase() as ProviderId;
      if (id in PROVIDERS) push(id, part.slice(idx + 1).trim());
    }
    return entries;
  }

  const maxModels = Math.max(...DEFAULT_ORDER.map((id) => PROVIDERS[id].defaultModels.length));
  for (let i = 0; i < maxModels; i++) {
    for (const id of DEFAULT_ORDER) {
      const model = PROVIDERS[id].defaultModels[i];
      if (model) push(id, model);
    }
  }
  return entries;
}

/** Safe-to-display description of the chain (never includes keys). */
export function describeChain(chain = getLlmChain()): string[] {
  return chain.map((e) => e.name);
}
