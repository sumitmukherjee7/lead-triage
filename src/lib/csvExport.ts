import type { LeadRow } from "@/lib/leads";

export const EXPORT_COLUMNS = [
  "lead_id", "received_at", "status", "channel", "source", "contact_name", "email", "company_name", "company_domain",
  "intent", "urgency", "budget", "confidence_score", "missing_fields", "domain_valid", "is_free_email", "website_live",
  "website_status_code", "website_title", "enrichment_errors", "routing_reason", "webhook_status", "duplicate_count",
  "external_id", "summary", "raw_text",
] as const;

/**
 * One CSV cell. Values starting with = + - @ (or tab/CR) are prefixed with a
 * quote so spreadsheet apps never evaluate attacker-supplied lead text as a
 * formula (CSV/formula injection).
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : Array.isArray(value) ? value.join("; ") : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function leadToCsvRow(l: LeadRow): string {
  const x = l.extracted;
  const e = l.enrichment;
  const values: Record<(typeof EXPORT_COLUMNS)[number], unknown> = {
    lead_id: l.id,
    received_at: new Date(l.created_at).toISOString(),
    status: l.status,
    channel: l.channel,
    source: l.source,
    contact_name: x?.contact_name,
    email: x?.email,
    company_name: x?.company_name,
    company_domain: x?.company_domain,
    intent: x?.intent,
    urgency: x?.urgency,
    budget: x?.budget,
    confidence_score: x?.confidence_score,
    missing_fields: x?.missing_fields,
    domain_valid: e?.domain_valid,
    is_free_email: e?.is_free_email,
    website_live: e?.website_live,
    website_status_code: e?.website_status_code,
    website_title: e?.website_title,
    enrichment_errors: e?.enrichment_errors,
    routing_reason: l.routing_reason,
    webhook_status: l.webhook_status,
    duplicate_count: l.duplicate_count,
    external_id: l.external_id,
    summary: x?.summary,
    raw_text: l.raw_text,
  };
  return EXPORT_COLUMNS.map((c) => csvCell(values[c])).join(",");
}

export function leadsToCsv(leads: LeadRow[]): string {
  // BOM so Excel opens UTF-8 (names, ₹, emoji) correctly.
  return `﻿${EXPORT_COLUMNS.join(",")}\r\n${leads.map(leadToCsvRow).join("\r\n")}\r\n`;
}
