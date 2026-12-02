import type { Enrichment, Extracted, RoutingCheck } from "@/lib/types";

export const CONFIDENCE_THRESHOLD = 0.75;

export interface RoutingInput {
  extracted: Extracted;
  enrichment: Enrichment;
  /** Model's judgement that the message asks for something actionable. */
  hasBusinessRequest: boolean;
  /** Every LLM provider failed; `extracted` holds heuristic fallback values. */
  llmFailed: boolean;
  llmError?: string | null;
  /** False when the text has no real words (symbols, digits, emoji). */
  meaningfulText: boolean;
  /** Deterministic prompt-injection findings on the raw text. */
  injectionSignals: string[];
  /** Details from the live lookups (see enrich/index.ts). */
  mx: { valid: boolean; lookupFailed: boolean; error: string | null } | null;
  website: { live: boolean; error: string | null } | null;
  disposableEmail: boolean;
}

export type RoutedStatus = "AUTO_QUALIFIED" | "NEEDS_REVIEW" | "REJECTED";

export interface RoutingDecision {
  status: RoutedStatus;
  /** Stable id of the rule that decided, for audits and tests. */
  rule: string;
  reason: string;
  checks: RoutingCheck[];
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Deterministic triage. The LLM only supplies facts (intent, confidence,
 * fields); the status is decided here, in a fixed order:
 *
 *  1. REJECTED      no meaningful text at all
 *  2. NEEDS_REVIEW  the LLM chain failed → a human must classify (never auto-reject/qualify blind)
 *  3. REJECTED      intent SPAM
 *  4. REJECTED      intent UNKNOWN and no actionable business request
 *  5. AUTO_QUALIFIED when every qualification check passes:
 *       SALES/PARTNERSHIP · confidence ≥ 0.75 · an email to reply to ·
 *       not a free/disposable mailbox · the sender is verified (business email
 *       domain with valid MX, or — if the MX lookup was inconclusive — a live
 *       company website) · no attempt to manipulate the classifier
 *  6. NEEDS_REVIEW  everything else, listing every failed check
 */
export function routeLead(i: RoutingInput): RoutingDecision {
  const e = i.extracted;
  const n = i.enrichment;

  if (!i.meaningfulText) {
    return {
      status: "REJECTED",
      rule: "R1_NO_MEANINGFUL_TEXT",
      reason: "Rejected: the input contains no meaningful text (only symbols, digits or emoji).",
      checks: [],
    };
  }
  if (i.llmFailed) {
    return {
      status: "NEEDS_REVIEW",
      rule: "R2_EXTRACTION_FAILED",
      reason: `Needs review: AI extraction failed (${(i.llmError ?? "all providers unavailable").slice(0, 160)}). Fields were filled by deterministic fallbacks, so a human must classify this lead.`,
      checks: [],
    };
  }
  if (e.intent === "SPAM") {
    return {
      status: "REJECTED",
      rule: "R3_SPAM",
      reason: `Rejected: classified as SPAM${i.injectionSignals.length ? `; the text also tries to manipulate the classifier (${i.injectionSignals[0]})` : ""}.`,
      checks: [],
    };
  }
  if (e.intent === "UNKNOWN" && !i.hasBusinessRequest) {
    return {
      status: "REJECTED",
      rule: "R4_NO_BUSINESS_REQUEST",
      reason: "Rejected: no actionable business request was found in the message (intent UNKNOWN).",
      checks: [],
    };
  }

  const emailDomain = e.email?.split("@")[1] ?? null;
  const qualifyingIntent = e.intent === "SALES" || e.intent === "PARTNERSHIP";
  const businessEmail = !!e.email && !n.is_free_email && !i.disposableEmail;

  // Sender verification. A definitive negative on the email domain (it does not
  // exist / cannot receive mail) is never overridden by a live website: the
  // contact address would bounce. The website path only helps when the MX
  // lookup itself was inconclusive.
  let verified = false;
  let verificationDetail: string;
  if (!e.email) {
    verified = false;
    verificationDetail = "no email address, so the sender cannot be verified";
  } else if (!businessEmail) {
    verified = false;
    verificationDetail = "a personal mailbox cannot verify the sender's company";
  } else if (i.mx?.valid) {
    verified = true;
    verificationDetail = `business email domain ${emailDomain} has valid MX records${n.website_live ? ` and the company website ${e.company_domain} is live (HTTP ${n.website_status_code})` : ""}`;
  } else if (i.mx && !i.mx.lookupFailed) {
    verified = false;
    verificationDetail = `email domain ${emailDomain} cannot receive email (${i.mx.error ?? "invalid MX"})`;
  } else if (n.website_live) {
    verified = true;
    verificationDetail = `MX lookup for ${emailDomain} was inconclusive, but the company website ${e.company_domain} is live (HTTP ${n.website_status_code})`;
  } else {
    verified = false;
    verificationDetail = `enrichment lookups failed: MX for ${emailDomain} (${i.mx?.error ?? "not run"}) and ${e.company_domain ? `website ${e.company_domain} (${i.website?.error ?? "not live"})` : "no company website to check"}`;
  }

  const checks: RoutingCheck[] = [
    {
      name: "intent",
      passed: qualifyingIntent,
      detail: qualifyingIntent
        ? `intent is ${e.intent}`
        : e.intent === "UNKNOWN"
          ? "intent is unclear (UNKNOWN)"
          : `${e.intent} request (only SALES or PARTNERSHIP leads auto-qualify)`,
    },
    {
      name: "confidence",
      passed: e.confidence_score >= CONFIDENCE_THRESHOLD,
      detail: `confidence ${e.confidence_score.toFixed(2)} ${e.confidence_score >= CONFIDENCE_THRESHOLD ? "meets" : "is below"} the ${CONFIDENCE_THRESHOLD} threshold`,
    },
    {
      name: "contact_info",
      passed: !!e.email,
      detail: e.email ? `contact email ${e.email}` : "no email address to contact the sender",
    },
    {
      name: "business_email",
      passed: businessEmail,
      detail: !e.email
        ? "no email to classify"
        : n.is_free_email
          ? `sender uses a free email provider (${emailDomain})`
          : i.disposableEmail
            ? `sender uses a disposable inbox (${emailDomain})`
            : `${emailDomain} is a business domain`,
    },
    { name: "sender_verified", passed: verified, detail: verificationDetail },
    {
      name: "no_manipulation",
      passed: i.injectionSignals.length === 0,
      detail: i.injectionSignals.length
        ? `text contains instructions aimed at the classifier (${i.injectionSignals.join("; ")})`
        : "no prompt-injection patterns found",
    },
  ];

  if (checks.every((c) => c.passed)) {
    return {
      status: "AUTO_QUALIFIED",
      rule: "R5_AUTO_QUALIFY",
      reason: `Auto-qualified: ${e.intent} intent with confidence ${e.confidence_score.toFixed(2)}; ${verificationDetail}.`,
      checks,
    };
  }

  // Report each underlying problem once (e.g. "no email" would otherwise repeat in three checks).
  const failed = checks.filter((c) => !c.passed);
  const details: string[] = [];
  for (const c of failed) {
    if (!e.email && (c.name === "business_email" || c.name === "sender_verified")) continue;
    if (c.name === "sender_verified" && !businessEmail) continue;
    details.push(c.detail);
  }
  return {
    status: "NEEDS_REVIEW",
    rule: "R6_REVIEW",
    reason: `Needs review: ${details.map((d, idx) => (idx === 0 ? sentence(d) : d)).join("; ")}.`,
    checks,
  };
}
