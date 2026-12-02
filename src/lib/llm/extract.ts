import "server-only";
import type { Db } from "@/lib/db";
import type { Source } from "@/lib/types";
import { acquireLlmToken } from "./bucket";
import { chatCompletion, type ChatMessage, type LlmFailureKind } from "./client";
import { heuristicExtraction } from "./heuristics";
import { parseLlmOutput, type LlmExtraction } from "./parse";
import { buildMessages, correctiveMessage, prepareMessageText } from "./prompt";
import { getLlmChain, type ChainEntry } from "./providers";

export interface ExtractionAttempt {
  model: string; // provider:model
  outcome: "ok" | "invalid_output" | "rate_limit_budget" | LlmFailureKind;
  latency_ms: number;
  status?: number;
  detail?: string;
}

export interface ExtractionOutcome {
  /** false → every provider failed; `data` is the heuristic fallback. */
  ok: boolean;
  data: LlmExtraction;
  model: string | null;
  attempts: ExtractionAttempt[];
  repairs: string[];
  truncated_input: boolean;
  /** First 1500 chars of the last model output, for the execution trace. */
  raw_output: string | null;
  error: string | null;
  total_ms: number;
}

export interface ExtractOptions {
  db?: Db | null;
  chain?: ChainEntry[];
  /** Overall time budget across all providers/retries. */
  budgetMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const PER_CALL_TIMEOUT_MS = 20_000;
const MAX_RETRY_AFTER_WAIT_S = 8;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs the extraction through the provider chain. For each provider:
 *   1. take a token from the global rate limiter (or skip the provider if the
 *      wait would blow the time budget);
 *   2. call with a hard timeout;
 *   3. malformed/incomplete JSON → one corrective re-ask on the same model;
 *      a short 429 Retry-After → wait once; a timeout/5xx → one quick retry;
 *   4. anything else → fail over to the next provider.
 * If the whole chain fails, the lead is NOT dropped: heuristic fields are
 * returned with ok=false and routing sends it to human review.
 */
export async function extractLead(rawText: string, source: Source, opts: ExtractOptions = {}): Promise<ExtractionOutcome> {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 45_000;
  const deadline = started + budgetMs;
  const sleep = opts.sleep ?? defaultSleep;
  const chain = opts.chain ?? getLlmChain();
  const attempts: ExtractionAttempt[] = [];
  const truncated = prepareMessageText(rawText).truncated;
  let lastOutput: string | null = null;
  let lastError: string | null = chain.length === 0 ? "no LLM provider configured (set GROQ_API_KEY or another provider key)" : null;

  for (const entry of chain) {
    const baseMessages = buildMessages(rawText, source);
    let messages: ChatMessage[] = baseMessages;
    let repairs: string[] = [];
    let correctiveUsed = false;
    let rateRetryUsed = false;
    let transientRetryUsed = false;

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining < 2_500) {
        lastError = `time budget of ${budgetMs} ms exhausted`;
        break;
      }
      const token = await acquireLlmToken(opts.db ?? null, entry.name, entry.provider.rpm, Math.min(10_000, remaining - 2_500));
      if (!token.acquired) {
        attempts.push({ model: entry.name, outcome: "rate_limit_budget", latency_ms: token.waitedMs, detail: "local rate limiter: no token within budget" });
        lastError = `${entry.name}: local rate limit budget exhausted`;
        break;
      }

      const res = await chatCompletion(entry, messages, {
        timeoutMs: Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now() - 500),
        fetchImpl: opts.fetchImpl,
      });

      if (res.ok) {
        lastOutput = res.content.slice(0, 1500);
        const parsed = parseLlmOutput(res.content);
        repairs = parsed.repairs;
        if (parsed.ok) {
          attempts.push({ model: entry.name, outcome: "ok", latency_ms: res.latencyMs, detail: parsed.repairs.length ? `repaired: ${parsed.repairs.join("; ")}` : undefined });
          return {
            ok: true,
            data: parsed.data,
            model: entry.name,
            attempts,
            repairs,
            truncated_input: truncated,
            raw_output: lastOutput,
            error: null,
            total_ms: Date.now() - started,
          };
        }
        attempts.push({ model: entry.name, outcome: "invalid_output", latency_ms: res.latencyMs, detail: parsed.error });
        lastError = `${entry.name}: ${parsed.error}`;
        if (correctiveUsed) break;
        correctiveUsed = true;
        messages = [...baseMessages, { role: "assistant", content: res.content.slice(0, 2000) }, correctiveMessage(parsed.error)];
        continue;
      }

      attempts.push({ model: entry.name, outcome: res.kind, latency_ms: res.latencyMs, status: res.status, detail: res.message });
      lastError = `${entry.name}: ${res.kind}${res.status ? ` (HTTP ${res.status})` : ""} — ${res.message}`;

      if (res.kind === "rate_limited" && !rateRetryUsed) {
        const wait = res.retryAfterSec ?? 2;
        if (wait <= MAX_RETRY_AFTER_WAIT_S && Date.now() + wait * 1000 < deadline - 3_000) {
          rateRetryUsed = true;
          await sleep(wait * 1000 + Math.random() * 250);
          continue;
        }
      }
      if ((res.kind === "timeout" || res.kind === "network" || res.kind === "server_error") && !transientRetryUsed && deadline - Date.now() > 8_000) {
        transientRetryUsed = true;
        await sleep(400 + Math.random() * 400);
        continue;
      }
      break; // auth / bad_request / long rate limit / repeated failure → next provider
    }
  }

  return {
    ok: false,
    data: heuristicExtraction(rawText),
    model: null,
    attempts,
    repairs: [],
    truncated_input: truncated,
    raw_output: lastOutput,
    error: lastError ?? "all LLM providers failed",
    total_ms: Date.now() - started,
  };
}
