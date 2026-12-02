import { z } from "zod";
import { INTENTS, URGENCIES, type Intent, type Urgency } from "@/lib/types";

/** What we ask the model for. `missing_fields` is computed in code, never trusted from the model. */
export interface LlmExtraction {
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: Intent;
  urgency: Urgency;
  budget: string | null;
  summary: string;
  confidence_score: number;
  has_business_request: boolean;
}

/** Final strict gate: whatever the repair step produced must satisfy this exactly. */
export const LlmExtractionSchema = z.object({
  contact_name: z.string().max(200).nullable(),
  email: z.string().max(320).nullable(),
  company_name: z.string().max(200).nullable(),
  company_domain: z.string().max(253).nullable(),
  intent: z.enum(INTENTS),
  urgency: z.enum(URGENCIES),
  budget: z.string().max(200).nullable(),
  summary: z.string().max(1000),
  confidence_score: z.number().min(0).max(1),
  has_business_request: z.boolean(),
});

export type ParseResult =
  | { ok: true; data: LlmExtraction; repairs: string[] }
  | { ok: false; error: string; repairs: string[] };

const NULLISH = new Set([
  "", "null", "none", "nil", "n/a", "na", "unknown", "not provided", "not specified", "not mentioned",
  "not available", "not given", "unspecified", "-", "--", "undefined", "no email", "no budget",
]);

const KEY_ALIASES: Record<string, string> = {
  name: "contact_name", contact: "contact_name", sender: "contact_name", sender_name: "contact_name", full_name: "contact_name",
  email_address: "email", contact_email: "email", sender_email: "email",
  company: "company_name", organization: "company_name", organisation: "company_name", org: "company_name",
  domain: "company_domain", website: "company_domain", company_website: "company_domain", url: "company_domain",
  confidence: "confidence_score", score: "confidence_score",
  business_request: "has_business_request", actionable: "has_business_request",
};

const INTENT_SYNONYMS: Record<string, Intent> = {
  SALE: "SALES", SALES_INQUIRY: "SALES", SALES_LEAD: "SALES", PURCHASE: "SALES", BUY: "SALES",
  PARTNER: "PARTNERSHIP", PARTNERSHIPS: "PARTNERSHIP", COLLABORATION: "PARTNERSHIP",
  SUPPORT_REQUEST: "SUPPORT", HELP: "SUPPORT", CUSTOMER_SUPPORT: "SUPPORT",
  JUNK: "SPAM", SCAM: "SPAM", PHISHING: "SPAM",
  OTHER: "UNKNOWN", NONE: "UNKNOWN", UNCLEAR: "UNKNOWN",
};

const URGENCY_SYNONYMS: Record<string, Urgency> = {
  URGENT: "HIGH", CRITICAL: "HIGH", IMMEDIATE: "HIGH", ASAP: "HIGH",
  NORMAL: "MEDIUM", MODERATE: "MEDIUM", MED: "MEDIUM",
  NONE: "LOW", NOT_URGENT: "LOW", MINIMAL: "LOW",
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Pulls the JSON object out of a completion that may be wrapped in prose or code fences. */
export function extractJsonObject(content: string): { value?: unknown; error?: string; repairs: string[] } {
  const repairs: string[] = [];
  let text = content.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    text = fenced[1].trim();
    repairs.push("stripped markdown code fence");
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return { error: "no JSON object found in model output", repairs };
  }
  if (start > 0 || end < text.length - 1) repairs.push("ignored text outside the JSON object");
  const candidate = text.slice(start, end + 1);
  try {
    return { value: JSON.parse(candidate), repairs };
  } catch (err) {
    const noTrailingCommas = candidate.replace(/,\s*([}\]])/g, "$1");
    if (noTrailingCommas !== candidate) {
      try {
        repairs.push("removed trailing commas");
        return { value: JSON.parse(noTrailingCommas), repairs };
      } catch {
        /* fall through */
      }
    }
    return { error: `malformed JSON (${(err as Error).message.slice(0, 120)})`, repairs };
  }
}

function coerceNullableString(value: unknown, key: string, repairs: string[]): string | null {
  if (value === undefined) {
    repairs.push(`missing key '${key}' → null`);
    return null;
  }
  if (value === null) return null;
  if (typeof value === "number" || typeof value === "boolean") {
    repairs.push(`coerced ${key} from ${typeof value} to string`);
    return String(value);
  }
  if (typeof value !== "string") {
    repairs.push(`${key} had type ${Array.isArray(value) ? "array" : typeof value} → null`);
    return null;
  }
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (NULLISH.has(trimmed.toLowerCase())) {
    if (trimmed !== "") repairs.push(`${key} placeholder '${trimmed}' → null`);
    return null;
  }
  return trimmed.slice(0, 200);
}

function coerceEnum<T extends string>(value: unknown, allowed: readonly T[], synonyms: Record<string, T>): T | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if ((allowed as readonly string[]).includes(v)) return v as T;
  return synonyms[v] ?? null;
}

function coerceConfidence(value: unknown, repairs: string[]): number | null {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value.replace("%", "")))) {
    n = Number(value.replace("%", ""));
    repairs.push("coerced confidence_score from string to number");
  } else return null;
  if (!Number.isFinite(n) || n < 0) return null;
  if (n > 1 && n <= 100) {
    repairs.push(`confidence_score ${n} looked like a percentage → ${n / 100}`);
    n = n / 100;
  }
  if (n > 1) return null;
  return Math.round(n * 100) / 100;
}

function coerceBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["true", "yes", "1"].includes(v)) return true;
    if (["false", "no", "0"].includes(v)) return false;
  }
  return null;
}

/**
 * Turns raw model text into a validated LlmExtraction. Cosmetic problems are
 * repaired and logged (fences, renamed keys, "N/A" placeholders, percentages);
 * problems that would change the routing decision — unparseable JSON, a
 * missing/invalid intent or confidence — are returned as errors so the caller
 * re-asks the model or fails over instead of guessing.
 */
export function parseLlmOutput(content: string): ParseResult {
  const extracted = extractJsonObject(content);
  const repairs = [...extracted.repairs];
  if (extracted.error) return { ok: false, error: extracted.error, repairs };

  let obj = extracted.value;
  if (Array.isArray(obj) && obj.length === 1 && isPlainObject(obj[0])) {
    obj = obj[0];
    repairs.push("unwrapped single-element array");
  }
  if (!isPlainObject(obj)) return { ok: false, error: "model output is not a JSON object", repairs };
  const values = Object.values(obj);
  if (!("intent" in obj) && values.length === 1 && isPlainObject(values[0])) {
    repairs.push(`unwrapped nested object '${Object.keys(obj)[0]}'`);
    obj = values[0];
  }

  const src: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(obj as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const target = KEY_ALIASES[key] ?? key;
    if (target in src) continue;
    if (target !== rawKey) repairs.push(`renamed key '${rawKey}' → '${target}'`);
    src[target] = value;
  }

  const intent = coerceEnum(src.intent, INTENTS, INTENT_SYNONYMS);
  if (!intent) {
    return {
      ok: false,
      error: src.intent === undefined ? "missing required key 'intent'" : `invalid intent '${String(src.intent).slice(0, 40)}'`,
      repairs,
    };
  }
  if (typeof src.intent === "string" && src.intent !== intent) repairs.push(`normalised intent '${src.intent}' → ${intent}`);

  const confidence = coerceConfidence(src.confidence_score, repairs);
  if (confidence === null) {
    return {
      ok: false,
      error:
        src.confidence_score === undefined
          ? "missing required key 'confidence_score'"
          : `invalid confidence_score '${String(src.confidence_score).slice(0, 20)}'`,
      repairs,
    };
  }

  let urgency = coerceEnum(src.urgency, URGENCIES, URGENCY_SYNONYMS);
  if (!urgency) {
    repairs.push(src.urgency === undefined ? "missing key 'urgency' → LOW" : `invalid urgency '${String(src.urgency).slice(0, 20)}' → LOW`);
    urgency = "LOW";
  }

  let summary = typeof src.summary === "string" ? src.summary.replace(/\s+/g, " ").trim() : "";
  if (typeof src.summary !== "string") repairs.push("missing/invalid summary → generated later");
  if (summary.length > 1000) {
    summary = summary.slice(0, 1000);
    repairs.push("truncated overlong summary");
  }

  let hasRequest = coerceBoolean(src.has_business_request);
  if (hasRequest === null) {
    hasRequest = intent === "SALES" || intent === "PARTNERSHIP" || intent === "SUPPORT";
    repairs.push(`missing/invalid has_business_request → derived ${hasRequest} from intent`);
  }

  const candidate = {
    contact_name: coerceNullableString(src.contact_name, "contact_name", repairs),
    email: coerceNullableString(src.email, "email", repairs),
    company_name: coerceNullableString(src.company_name, "company_name", repairs),
    company_domain: coerceNullableString(src.company_domain, "company_domain", repairs),
    intent,
    urgency,
    budget: coerceNullableString(src.budget, "budget", repairs),
    summary,
    confidence_score: confidence,
    has_business_request: hasRequest,
  };

  const parsed = LlmExtractionSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, error: `schema validation failed: ${z.prettifyError(parsed.error).slice(0, 200)}`, repairs };
  }
  return { ok: true, data: parsed.data, repairs };
}
