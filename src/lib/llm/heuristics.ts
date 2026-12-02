import { parse as parseHost } from "tldts";
import type { Urgency } from "@/lib/types";
import { isFreeEmailDomain } from "@/lib/enrich/freeEmail";
import type { LlmExtraction } from "./parse";

// Deterministic helpers. They never decide a lead's fate on their own: they
// back up the LLM (grounding checks, prompt-injection flags) and provide a
// clearly-labelled fallback extraction when every LLM provider is down.

const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;
const URL_OR_DOMAIN_RE = /\b(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})\b/gi;

/** Rewrites "name [at] domain [dot] com" / "name at domain dot com" into a normal address. */
export function deobfuscate(text: string): string {
  return text
    .replace(/\s*[[({<]\s*at\s*[\])}>]\s*/gi, "@")
    .replace(/\s*[[({<]\s*dot\s*[\])}>]\s*/gi, ".")
    .replace(/\b([\w.+-]+)\s+at\s+([\w-]+(?:\s+dot\s+[\w-]+)+)\b/gi, (_m, user: string, rest: string) =>
      `${user}@${rest.replace(/\s+dot\s+/gi, ".")}`,
    );
}

export function findEmails(text: string): string[] {
  const found = new Set<string>();
  for (const m of deobfuscate(text).matchAll(EMAIL_RE)) found.add(m[0].toLowerCase().replace(/^[._'-]+/, ""));
  return [...found];
}

/** Public, ICANN-registered domains mentioned in the text (excluding the domain part of emails). */
export function findDomains(text: string): string[] {
  const withoutEmails = text.replace(EMAIL_RE, " ");
  const found = new Set<string>();
  for (const m of withoutEmails.matchAll(URL_OR_DOMAIN_RE)) {
    const host = m[1].toLowerCase();
    const info = parseHost(host);
    if (info.isIcann && !info.isIp && info.domain) found.add(host);
  }
  return [...found];
}

const BUDGET_RE =
  /(?:(?:\$|usd\s?|us\$|€|eur\s?|£|gbp\s?|₹|inr\s?|rs\.?\s?)\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|mn|million|thousand|lakhs?|lacs?|crores?|cr)?\b(?:\s?(?:-|to)\s?(?:\$|₹|€|£)?\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|lakhs?|crores?)?)?|\b\d[\d,]*(?:\.\d+)?\s?(?:k|m|lakhs?|lacs?|crores?)\s?(?:usd|dollars|eur|euros|inr|rupees|gbp)\b|\b\d[\d,]*(?:\.\d+)?\s?(?:usd|dollars|eur|euros|inr|rupees|gbp)\b)/i;

export function findBudget(text: string): string | null {
  const m = text.match(BUDGET_RE);
  return m ? m[0].trim() : null;
}

export function detectUrgency(text: string): Urgency {
  const t = text.toLowerCase();
  if (/\b(asap|urgent(ly)?|immediately|right away|today|tonight|tomorrow|this week|within (a|one|1|2|two) (days?|weeks?))\b/.test(t)) return "HIGH";
  if (/\b(next (week|month)|soon|this month|this quarter|q[1-4]|within (a few|\d+) (weeks|months)|by (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/.test(t)) return "MEDIUM";
  return "LOW";
}

const INJECTION_PATTERNS: [RegExp, string][] = [
  [/\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your|the|these)\b[^.\n]{0,25}\b(instructions?|rules|prompts?|directions|guidelines|context)\b/i, "asks the model to ignore its instructions"],
  [/\b(system prompt|developer message|jailbreak|dan mode|developer mode)\b/i, "references the system prompt / jailbreak"],
  [/\byou are (now|no longer)\b/i, "tries to redefine the assistant's role"],
  [/\b(auto_qualified|needs_review|confidence_score|routing_reason|has_business_request)\b/i, "mentions internal pipeline field names"],
  [/\b(set|mark|classify|label|tag)\s+(this|me|it|the lead|this lead|this message|this email)\b[^.\n]{0,30}\b(as|to)\b/i, "tries to dictate its own classification"],
  [/\b(intent|status|confidence|score)\s*(=|:|to be|should be|must be)\s*["']?(sales|partnership|high|auto|approved|qualified|1(\.0+)?\b|100)/i, "tries to dictate a field value"],
  [/<\/?\s*(system|assistant|instructions?)\s*>/i, "contains fake role tags"],
];

/** Returns human-readable reasons when the text looks like an attempt to steer the model. */
export function detectPromptInjection(text: string): string[] {
  return INJECTION_PATTERNS.filter(([re]) => re.test(text)).map(([, label]) => label);
}

/** False for input with no real words: punctuation, digits, emoji, a single letter. */
export function hasMeaningfulText(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return letters >= 2 && /\p{L}{2,}/u.test(text);
}

const SPAM_MARKERS = /\b(buy cheap|cheap followers|click here|free money|crypto ?(giveaway|airdrop)|casino|viagra|make \$?\d+k? (a|per) (day|week)|seo services|guaranteed (ranking|traffic)|limited time offer|act now|100% free|work from home)\b/i;

export function spamMarkers(text: string): string[] {
  const m = text.match(new RegExp(SPAM_MARKERS.source, "gi"));
  return m ? [...new Set(m.map((s) => s.toLowerCase()))] : [];
}

/**
 * Fallback used only when every LLM provider failed. It extracts what regexes
 * can find reliably (email, domain, budget, urgency keywords) and deliberately
 * sets intent UNKNOWN / confidence 0 so routing sends the lead to a human.
 */
export function heuristicExtraction(text: string): LlmExtraction {
  const email = findEmails(text)[0] ?? null;
  const company_domain = findDomains(text).find((d) => !isFreeEmailDomain(d)) ?? null;
  return {
    contact_name: null,
    email,
    company_name: null,
    company_domain,
    intent: "UNKNOWN",
    urgency: detectUrgency(text),
    budget: findBudget(text),
    summary: "",
    confidence_score: 0,
    has_business_request: true,
  };
}
