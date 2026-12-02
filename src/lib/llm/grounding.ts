import { getDomain, parse as parseHost } from "tldts";
import { OPTIONAL_FIELDS, type Extracted, type OptionalField, type Source } from "@/lib/types";
import { isDisposableEmailDomain, isFreeEmailDomain } from "@/lib/enrich/freeEmail";
import { deobfuscate } from "./heuristics";
import type { LlmExtraction } from "./parse";

const EMAIL_EXACT = /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}$/;
const CORPORATE_SUFFIXES = new Set([
  "inc", "llc", "ltd", "limited", "pvt", "private", "co", "corp", "corporation", "company", "gmbh", "plc", "llp", "sa", "ag", "bv", "the",
]);

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);

export function isValidEmail(email: string): boolean {
  if (email.length > 254 || !EMAIL_EXACT.test(email)) return false;
  const host = parseHost(email.split("@")[1]);
  return !!host.isIcann && !host.isIp && !!host.domain;
}

/**
 * Turns "https://www.Acme.com:8080/about?x" into "acme.com". Returns null for
 * anything that is not a public, ICANN-registered hostname (IPs, localhost,
 * internal TLDs) — which also keeps the website check away from internal hosts.
 */
export function normalizeDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  let v = value.trim().toLowerCase();
  if (v.includes("@")) v = v.split("@").pop()!;
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "").replace(/^www\./, "");
  if (!v || v.length > 253) return null;
  let hostname: string;
  try {
    hostname = new URL(`http://${v}`).hostname; // IDN → punycode, rejects junk characters
  } catch {
    return null;
  }
  const info = parseHost(hostname);
  if (!info.isIcann || info.isIp || !info.domain) return null;
  return hostname;
}

export interface FinalizeResult {
  extracted: Extracted;
  /** Every correction made to the model output, shown in the execution trace. */
  notes: string[];
}

/**
 * Deterministic post-processing of the model output:
 *  - grounding: email, domain, names and budget must actually appear in the
 *    message, otherwise they are treated as hallucinations and set to null;
 *  - company_domain is never a free-mail provider, and is inferred from a
 *    business email domain when the message gives no website;
 *  - missing_fields is computed here, never taken from the model.
 */
export function finalizeExtraction(data: LlmExtraction, rawText: string, source: Source): FinalizeResult {
  const notes: string[] = [];
  const text = fold(rawText);
  const deob = fold(deobfuscate(rawText));
  const textWords = new Set(words(rawText));
  const compactText = text.replace(/\s+/g, "");

  // email
  let email = data.email ? data.email.trim().replace(/^mailto:/i, "").replace(/[<>()[\]"']/g, "").toLowerCase() : null;
  if (email && !isValidEmail(email)) {
    notes.push(`email '${email}' is not a valid address → null`);
    email = null;
  }
  if (email && !text.includes(email) && !deob.includes(email)) {
    notes.push(`email '${email}' does not appear in the message → null (possible hallucination)`);
    email = null;
  }
  const emailDomain = email ? email.split("@")[1] : null;

  // company_domain
  let domain = normalizeDomain(data.company_domain);
  if (data.company_domain && !domain) notes.push(`company_domain '${data.company_domain}' is not a public domain → null`);
  if (domain && (isFreeEmailDomain(domain) || isDisposableEmailDomain(domain))) {
    notes.push(`company_domain '${domain}' is an email provider, not a company website → null`);
    domain = null;
  }
  if (domain) {
    const registrable = getDomain(domain);
    const grounded =
      text.includes(domain) ||
      (!!registrable && text.includes(registrable)) ||
      (!!emailDomain && (emailDomain === domain || getDomain(emailDomain) === registrable));
    if (!grounded) {
      notes.push(`company_domain '${domain}' does not appear in the message → null (possible hallucination)`);
      domain = null;
    }
  }
  if (!domain && emailDomain && !isFreeEmailDomain(emailDomain) && !isDisposableEmailDomain(emailDomain)) {
    domain = getDomain(emailDomain) ?? emailDomain;
    notes.push(`company_domain inferred from the business email domain (${domain})`);
  }

  // names: every meaningful token must appear in the message
  const groundName = (value: string | null, label: string, ignoreSuffixes: boolean): string | null => {
    if (!value) return null;
    const v = value.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!v || v.includes("@")) return null;
    const tokens = words(v).filter((t) => !(ignoreSuffixes && CORPORATE_SUFFIXES.has(t)));
    if (tokens.length === 0) return null;
    const grounded = tokens.every((t) => textWords.has(t)) || compactText.includes(tokens.join(""));
    if (!grounded) {
      notes.push(`${label} '${v}' does not appear in the message → null (possible hallucination)`);
      return null;
    }
    return v;
  };
  const contact_name = groundName(data.contact_name, "contact_name", false);
  const company_name = groundName(data.company_name, "company_name", true);

  // budget: the literal text, or at least its leading number, must appear
  let budget = data.budget ? data.budget.trim().slice(0, 100) : null;
  if (budget) {
    const compactBudget = fold(budget).replace(/[\s,]/g, "");
    const firstNumber = budget.match(/\d+/)?.[0];
    const grounded =
      compactText.replace(/,/g, "").includes(compactBudget) ||
      (!!firstNumber && text.replace(/,/g, "").includes(firstNumber));
    if (!grounded) {
      notes.push(`budget '${budget}' does not appear in the message → null (possible hallucination)`);
      budget = null;
    }
  }

  let summary = data.summary.replace(/\s+/g, " ").trim();
  if (!summary) {
    const preview = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
    summary = `Inbound ${source} message: "${preview}${rawText.length > 140 ? "…" : ""}"`;
    notes.push("summary missing → generated from the message text");
  } else if (summary.length > 300) {
    summary = `${summary.slice(0, 297)}…`;
  }

  const partial = { contact_name, email, company_name, company_domain: domain, budget };
  const missing_fields = OPTIONAL_FIELDS.filter((f) => partial[f] === null) as OptionalField[];

  return {
    extracted: {
      ...partial,
      intent: data.intent,
      urgency: data.urgency,
      summary,
      confidence_score: Math.round(Math.min(1, Math.max(0, data.confidence_score)) * 100) / 100,
      missing_fields,
    },
    notes,
  };
}
