// Shared types used by both the API and the dashboard. No server-only imports here.

export const SOURCES = ["email", "form", "dm", "transcript"] as const;
export type KnownSource = (typeof SOURCES)[number];
export type Source = KnownSource | "unknown";

export const INTENTS = ["SALES", "PARTNERSHIP", "SUPPORT", "SPAM", "UNKNOWN"] as const;
export type Intent = (typeof INTENTS)[number];

export const URGENCIES = ["HIGH", "MEDIUM", "LOW"] as const;
export type Urgency = (typeof URGENCIES)[number];

/** Final routing statuses (PROCESSING only exists while the pipeline runs). */
export const LEAD_STATUSES = [
  "AUTO_QUALIFIED",
  "NEEDS_REVIEW",
  "APPROVED",
  "REJECTED",
  "PROCESSING",
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export type Channel = "ui" | "csv" | "webhook";

/** Fields that are reported in `missing_fields` when null. */
export const OPTIONAL_FIELDS = [
  "contact_name",
  "email",
  "company_name",
  "company_domain",
  "budget",
] as const;
export type OptionalField = (typeof OPTIONAL_FIELDS)[number];

export interface Extracted {
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: Intent;
  urgency: Urgency;
  budget: string | null;
  summary: string;
  confidence_score: number;
  missing_fields: OptionalField[];
}

export interface Enrichment {
  domain_valid: boolean;
  is_free_email: boolean;
  website_live: boolean;
  website_status_code: number | null;
  website_title: string | null;
  enrichment_errors: string[];
}

export type WebhookStatus = "PENDING" | "DELIVERED" | "FAILED" | "NOT_CONFIGURED";

/** Response contract of POST /api/ingest (Section 2.1 of the spec) + 2 additive fields. */
export interface IngestResponse {
  lead_id: string;
  status: Exclude<LeadStatus, "PROCESSING" | "APPROVED"> | "APPROVED";
  extracted: Extracted;
  enrichment: Enrichment;
  routing_reason: string;
  /** true when this exact text was already ingested; the original lead is returned. */
  duplicate: boolean;
  /** Link to this lead's execution trace in the dashboard. */
  trace_url?: string;
}

export interface RoutingCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface LeadSummary {
  id: string;
  created_at: string;
  updated_at: string;
  channel: Channel;
  source: Source;
  status: LeadStatus;
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: Intent | null;
  urgency: Urgency | null;
  confidence_score: number | null;
  routing_reason: string | null;
  webhook_status: WebhookStatus | null;
  duplicate_count: number;
  summary: string | null;
  batch_id: string | null;
}

export interface LeadEvent {
  id: string;
  at: string;
  step: string;
  level: "info" | "warn" | "error";
  message: string;
  duration_ms: number | null;
  data: unknown;
}

export interface WebhookDelivery {
  id: string;
  at: string;
  trigger: string;
  target: string | null;
  attempt: number;
  success: boolean;
  status_code: number | null;
  duration_ms: number | null;
  error: string | null;
  response_excerpt: string | null;
}

export interface LeadDetail extends LeadSummary {
  raw_text: string;
  external_id: string | null;
  processed_at: string | null;
  reviewed_at: string | null;
  extracted: Extracted | null;
  enrichment: Enrichment | null;
  routing: { rule: string; checks: RoutingCheck[] } | null;
  extraction_meta: unknown;
  enrichment_meta: unknown;
  last_duplicate_at: string | null;
  events: LeadEvent[];
  deliveries: WebhookDelivery[];
}

export type BatchRowStatus = "queued" | "processing" | "done" | "duplicate" | "invalid" | "failed";

export interface BatchRow {
  row_number: number;
  line_number: number | null;
  external_id: string | null;
  source: string | null;
  preview: string;
  status: BatchRowStatus;
  error: string | null;
  warnings: string[];
  lead_id: string | null;
  lead_status: LeadStatus | null;
  attempts: number;
}

export interface BatchSummary {
  id: string;
  created_at: string;
  filename: string | null;
  status: "queued" | "running" | "completed";
  total_rows: number;
  warnings: string[];
  counts: Record<BatchRowStatus, number>;
  outcomes: Partial<Record<LeadStatus, number>>;
  started_at: string | null;
  completed_at: string | null;
}
