import "server-only";
import { requestExtras, type ChainEntry } from "./providers";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type LlmFailureKind =
  | "rate_limited"
  | "timeout"
  | "network"
  | "auth"
  | "bad_request"
  | "server_error"
  | "bad_response";

export type LlmCallResult =
  | {
      ok: true;
      content: string;
      latencyMs: number;
      finishReason?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    }
  | {
      ok: false;
      kind: LlmFailureKind;
      status?: number;
      retryAfterSec?: number;
      message: string;
      latencyMs: number;
    };

export interface CallOptions {
  timeoutMs: number;
  maxTokens?: number;
  jsonMode?: boolean;
  /** Plain request: no JSON mode and no provider extras (used after a 400 about an unsupported field). */
  compat?: boolean;
  fetchImpl?: typeof fetch;
}

/** Parses Retry-After (seconds or HTTP date) or Groq-style "try again in 7.5s" hints. */
export function parseRetryAfter(header: string | null, bodyText = ""): number | undefined {
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1000);
  }
  const m = bodyText.match(/try again in\s+(?:(\d+)m)?\s*(\d+(?:\.\d+)?)\s*(ms|s)/i);
  if (m) {
    const minutes = m[1] ? Number(m[1]) : 0;
    const value = Number(m[2]);
    return minutes * 60 + (m[3].toLowerCase() === "ms" ? value / 1000 : value);
  }
  return undefined;
}

function providerErrorMessage(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText);
    const err = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
    const msg = typeof err === "string" ? err : err?.message;
    if (msg) return String(msg).slice(0, 300);
  } catch {
    /* not JSON */
  }
  return bodyText.slice(0, 300) || "empty response body";
}

/**
 * One OpenAI-compatible chat completion call with a hard timeout. Never
 * throws: every failure is classified so the caller can decide between
 * retrying, waiting, or failing over to the next provider.
 */
export async function chatCompletion(
  entry: ChainEntry,
  messages: ChatMessage[],
  opts: CallOptions,
): Promise<LlmCallResult> {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const doFetch = opts.fetchImpl ?? fetch;

  const body: Record<string, unknown> = {
    model: entry.model,
    messages,
    temperature: 0,
    // Reasoning models spend part of this on (hidden) reasoning before the JSON.
    max_tokens: opts.maxTokens ?? 1200,
  };
  if (!opts.compat) {
    if (opts.jsonMode !== false) body.response_format = { type: "json_object" };
    Object.assign(body, requestExtras(entry));
  }

  let res: Response;
  try {
    res = await doFetch(`${entry.provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${entry.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
    return {
      ok: false,
      kind: timedOut ? "timeout" : "network",
      message: timedOut ? `no response within ${opts.timeoutMs} ms` : `network error: ${e.message}`,
      latencyMs: elapsed(),
    };
  }

  let text = "";
  try {
    text = await res.text();
  } catch (err) {
    return { ok: false, kind: "network", status: res.status, message: `failed reading body: ${(err as Error).message}`, latencyMs: elapsed() };
  }

  if (!res.ok) {
    const message = providerErrorMessage(text);
    const status = res.status;
    if (status === 429) {
      return { ok: false, kind: "rate_limited", status, retryAfterSec: parseRetryAfter(res.headers.get("retry-after"), text), message, latencyMs: elapsed() };
    }
    const kind: LlmFailureKind =
      status === 401 || status === 403 ? "auth" : status >= 500 ? "server_error" : status === 408 ? "timeout" : "bad_request";
    return { ok: false, kind, status, message, latencyMs: elapsed() };
  }

  let payload: {
    choices?: { message?: { content?: unknown }; finish_reason?: string }[];
    usage?: Record<string, number>;
    error?: unknown;
  };
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, kind: "bad_response", status: res.status, message: "provider returned non-JSON body", latencyMs: elapsed() };
  }
  // Some gateways (e.g. OpenRouter) report upstream failures inside a 200 body.
  if (payload.error) {
    return { ok: false, kind: "server_error", status: res.status, message: providerErrorMessage(text), latencyMs: elapsed() };
  }
  const choice = payload.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string" || content.trim() === "") {
    return {
      ok: false,
      kind: "bad_response",
      status: res.status,
      message: `empty completion (finish_reason=${choice?.finish_reason ?? "unknown"})`,
      latencyMs: elapsed(),
    };
  }
  return { ok: true, content, latencyMs: elapsed(), finishReason: choice?.finish_reason, usage: payload.usage };
}
