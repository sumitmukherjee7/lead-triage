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

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  groq: {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    defaultModels: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
    rpm: 25, // free tier: 30 RPM per model
  },
  cerebras: {
    id: "cerebras",
    label: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    keyEnv: "CEREBRAS_API_KEY",
    defaultModels: ["llama-3.3-70b"],
    rpm: 25, // free tier: 30 RPM
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyEnv: "GEMINI_API_KEY",
    defaultModels: ["gemini-2.5-flash-lite"],
    rpm: 8, // free tier: ~10-15 RPM depending on model
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    defaultModels: ["meta-llama/llama-3.3-70b-instruct:free"],
    rpm: 12, // free models: 20 RPM, low daily cap — last resort
  },
};

const DEFAULT_ORDER: ProviderId[] = ["groq", "cerebras", "gemini", "openrouter"];

export interface ChainEntry {
  provider: ProviderSpec;
  model: string;
  apiKey: string;
  /** "provider:model" — used for logs and the rate-limit bucket key. */
  name: string;
}

/**
 * Builds the ordered failover chain. `LLM_CHAIN` (e.g.
 * "groq:llama-3.3-70b-versatile,cerebras:llama-3.3-70b,gemini:gemini-2.5-flash-lite")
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
