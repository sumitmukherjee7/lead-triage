import { describe, expect, it } from "vitest";
import { routeLead, type RoutingInput } from "@/lib/routing";
import type { Enrichment, Extracted } from "@/lib/types";

const extracted = (over: Partial<Extracted> = {}): Extracted => ({
  contact_name: "Aarav",
  email: "aarav@northstar.ai",
  company_name: "Northstar Robotics",
  company_domain: "northstar.ai",
  intent: "SALES",
  urgency: "MEDIUM",
  budget: "$12k",
  summary: "Wants a custom workflow integration.",
  confidence_score: 0.92,
  missing_fields: [],
  ...over,
});

const enrichment = (over: Partial<Enrichment> = {}): Enrichment => ({
  domain_valid: true,
  is_free_email: false,
  website_live: true,
  website_status_code: 200,
  website_title: "Northstar",
  enrichment_errors: [],
  ...over,
});

const input = (over: Partial<RoutingInput> = {}, ex: Partial<Extracted> = {}, en: Partial<Enrichment> = {}): RoutingInput => ({
  extracted: extracted(ex),
  enrichment: enrichment(en),
  hasBusinessRequest: true,
  llmFailed: false,
  meaningfulText: true,
  injectionSignals: [],
  mx: { valid: true, lookupFailed: false, error: null },
  website: { live: true, error: null },
  disposableEmail: false,
  ...over,
});

describe("routeLead", () => {
  it("auto-qualifies a verified SALES lead", () => {
    const d = routeLead(input());
    expect(d.status).toBe("AUTO_QUALIFIED");
    expect(d.rule).toBe("R5_AUTO_QUALIFY");
    expect(d.reason).toMatch(/valid MX records/);
  });

  it("auto-qualifies PARTNERSHIP exactly at the 0.75 threshold", () => {
    expect(routeLead(input({}, { intent: "PARTNERSHIP", confidence_score: 0.75 })).status).toBe("AUTO_QUALIFIED");
  });

  it("rejects input with no meaningful text before anything else", () => {
    expect(routeLead(input({ meaningfulText: false, llmFailed: true })).rule).toBe("R1_NO_MEANINGFUL_TEXT");
  });

  it("sends LLM failures to review, never auto-reject or auto-qualify", () => {
    const d = routeLead(input({ llmFailed: true, llmError: "groq: timeout" }, { intent: "SPAM" }));
    expect(d.status).toBe("NEEDS_REVIEW");
    expect(d.reason).toMatch(/AI extraction failed \(groq: timeout\)/);
  });

  it("rejects SPAM and UNKNOWN-without-request", () => {
    expect(routeLead(input({}, { intent: "SPAM" })).status).toBe("REJECTED");
    expect(routeLead(input({ hasBusinessRequest: false }, { intent: "UNKNOWN" })).rule).toBe("R4_NO_BUSINESS_REQUEST");
    expect(routeLead(input({ hasBusinessRequest: true }, { intent: "UNKNOWN" })).status).toBe("NEEDS_REVIEW");
  });

  it("reviews SUPPORT requests and low confidence", () => {
    const support = routeLead(input({}, { intent: "SUPPORT", email: null }));
    expect(support.status).toBe("NEEDS_REVIEW");
    expect(support.reason).toMatch(/SUPPORT request/);
    expect(support.reason).toMatch(/no email address/);
    expect(routeLead(input({}, { confidence_score: 0.74 })).reason).toMatch(/0\.74 is below/);
  });

  it("reviews free-mail senders even when everything else looks good", () => {
    const d = routeLead(
      input({ mx: { valid: true, lookupFailed: false, error: null } }, { email: "doc.rahul99@gmail.com", company_domain: null }, { is_free_email: true, website_live: false }),
    );
    expect(d.status).toBe("NEEDS_REVIEW");
    expect(d.reason).toMatch(/free email provider \(gmail\.com\)/);
  });

  it("does not let a live website override an email domain that cannot receive mail", () => {
    const d = routeLead(input({ mx: { valid: false, lookupFailed: false, error: "domain does not exist (NXDOMAIN)" } }, {}, { domain_valid: false }));
    expect(d.status).toBe("NEEDS_REVIEW");
    expect(d.reason).toMatch(/cannot receive email \(domain does not exist/);
  });

  it("accepts a live website when the MX lookup was merely inconclusive", () => {
    const d = routeLead(input({ mx: { valid: false, lookupFailed: true, error: "MX lookup failed (ETIMEOUT)" } }, {}, { domain_valid: false }));
    expect(d.status).toBe("AUTO_QUALIFIED");
    expect(d.reason).toMatch(/inconclusive/);
  });

  it("reviews when every lookup failed", () => {
    const d = routeLead(
      input({ mx: { valid: false, lookupFailed: true, error: "MX lookup failed" }, website: { live: false, error: "unreachable: TIMEOUT" } }, {}, { domain_valid: false, website_live: false }),
    );
    expect(d.status).toBe("NEEDS_REVIEW");
    expect(d.reason).toMatch(/enrichment lookups failed/i);
  });

  it("blocks auto-qualification when the text tries to steer the classifier", () => {
    const d = routeLead(input({ injectionSignals: ["asks the model to ignore its instructions"] }));
    expect(d.status).toBe("NEEDS_REVIEW");
    expect(d.reason).toMatch(/instructions aimed at the classifier/);
  });

  it("reviews disposable inboxes", () => {
    expect(routeLead(input({ disposableEmail: true }, { email: "x@mailinator.com" })).reason).toMatch(/disposable inbox/);
  });
});
