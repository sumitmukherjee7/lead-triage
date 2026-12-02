import "server-only";
import { randomBytes } from "node:crypto";
import { json, type Db } from "@/lib/db";
import type {
  Channel,
  Enrichment,
  Extracted,
  IngestResponse,
  LeadDetail,
  LeadEvent,
  LeadStatus,
  LeadSummary,
  Source,
  WebhookDelivery,
} from "@/lib/types";

export interface LeadRow {
  id: string;
  created_at: Date;
  updated_at: Date;
  processed_at: Date | null;
  reviewed_at: Date | null;
  channel: Channel;
  source: Source;
  raw_text: string;
  content_hash: string;
  external_id: string | null;
  batch_id: string | null;
  status: LeadStatus;
  extracted: Extracted | null;
  enrichment: Enrichment | null;
  routing_reason: string | null;
  routing: LeadDetail["routing"];
  extraction_meta: unknown;
  enrichment_meta: unknown;
  webhook_status: LeadSummary["webhook_status"];
  webhook_last_at: Date | null;
  duplicate_count: number;
  last_duplicate_at: Date | null;
}

/** Time-sortable id, e.g. lead_mbx3k2a1-9f2c4e1d. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export const EMPTY_ENRICHMENT: Enrichment = {
  domain_valid: false,
  is_free_email: false,
  website_live: false,
  website_status_code: null,
  website_title: null,
  enrichment_errors: [],
};

export async function insertProcessingLead(
  db: Db,
  lead: { id: string; channel: Channel; source: Source; raw_text: string; content_hash: string; external_id: string | null; batch_id: string | null },
): Promise<boolean> {
  const rows = await db.query(
    `INSERT INTO leads (id, channel, source, raw_text, content_hash, external_id, batch_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROCESSING')
     ON CONFLICT (content_hash) DO NOTHING
     RETURNING id`,
    [lead.id, lead.channel, lead.source, lead.raw_text, lead.content_hash, lead.external_id, lead.batch_id],
  );
  return rows.length === 1;
}

export async function getLead(db: Db, id: string): Promise<LeadRow | null> {
  const rows = await db.query<LeadRow>(`SELECT * FROM leads WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function getLeadByHash(db: Db, hash: string): Promise<LeadRow | null> {
  const rows = await db.query<LeadRow>(`SELECT * FROM leads WHERE content_hash = $1`, [hash]);
  return rows[0] ?? null;
}

/** Atomically takes over a lead stuck in PROCESSING (its worker died). */
export async function claimStaleProcessing(db: Db, id: string, staleSeconds: number): Promise<boolean> {
  const rows = await db.query(
    `UPDATE leads SET updated_at = now()
      WHERE id = $1 AND status = 'PROCESSING' AND updated_at < now() - make_interval(secs => $2)
      RETURNING id`,
    [id, staleSeconds],
  );
  return rows.length === 1;
}

export async function recordDuplicate(db: Db, id: string) {
  await db.query(
    `UPDATE leads SET duplicate_count = duplicate_count + 1, last_duplicate_at = now() WHERE id = $1`,
    [id],
  );
}

export async function saveLeadResult(
  db: Db,
  id: string,
  r: {
    status: LeadStatus;
    extracted: Extracted;
    enrichment: Enrichment;
    routing_reason: string;
    routing: LeadDetail["routing"];
    extraction_meta: unknown;
    enrichment_meta: unknown;
    webhook_status: LeadSummary["webhook_status"];
  },
) {
  await db.query(
    `UPDATE leads SET status = $2, extracted = $3::jsonb, enrichment = $4::jsonb, routing_reason = $5,
            routing = $6::jsonb, extraction_meta = $7::jsonb, enrichment_meta = $8::jsonb,
            webhook_status = $9, processed_at = now(), updated_at = now()
      WHERE id = $1`,
    [id, r.status, json(r.extracted), json(r.enrichment), r.routing_reason, json(r.routing), json(r.extraction_meta), json(r.enrichment_meta), r.webhook_status],
  );
}

export function toIngestResponse(row: LeadRow, duplicate: boolean, baseUrl?: string): IngestResponse {
  const extracted: Extracted =
    row.extracted ?? {
      contact_name: null, email: null, company_name: null, company_domain: null, intent: "UNKNOWN", urgency: "LOW",
      budget: null, summary: "", confidence_score: 0, missing_fields: ["contact_name", "email", "company_name", "company_domain", "budget"],
    };
  return {
    lead_id: row.id,
    status: row.status === "PROCESSING" ? "NEEDS_REVIEW" : row.status,
    extracted,
    enrichment: row.enrichment ?? EMPTY_ENRICHMENT,
    routing_reason: row.routing_reason ?? "",
    duplicate,
    ...(baseUrl ? { trace_url: `${baseUrl}/?lead=${row.id}` } : {}),
  };
}

export function toSummary(row: LeadRow): LeadSummary {
  return {
    id: row.id,
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    channel: row.channel,
    source: row.source,
    status: row.status,
    contact_name: row.extracted?.contact_name ?? null,
    email: row.extracted?.email ?? null,
    company_name: row.extracted?.company_name ?? null,
    company_domain: row.extracted?.company_domain ?? null,
    intent: row.extracted?.intent ?? null,
    urgency: row.extracted?.urgency ?? null,
    confidence_score: row.extracted?.confidence_score ?? null,
    routing_reason: row.routing_reason,
    webhook_status: row.webhook_status,
    duplicate_count: row.duplicate_count,
    summary: row.extracted?.summary ?? null,
    batch_id: row.batch_id,
  };
}

export async function getLeadDetail(db: Db, id: string): Promise<LeadDetail | null> {
  const row = await getLead(db, id);
  if (!row) return null;
  const [events, deliveries] = await Promise.all([
    db.query<LeadEvent & { at: Date }>(
      `SELECT id::text AS id, at, step, level, message, duration_ms, data FROM lead_events WHERE lead_id = $1 ORDER BY at, id`,
      [id],
    ),
    db.query<WebhookDelivery & { at: Date }>(
      `SELECT id::text AS id, at, trigger, target, attempt, success, status_code, duration_ms, error, response_excerpt
         FROM webhook_deliveries WHERE lead_id = $1 ORDER BY id DESC LIMIT 50`,
      [id],
    ),
  ]);
  return {
    ...toSummary(row),
    raw_text: row.raw_text,
    external_id: row.external_id,
    processed_at: iso(row.processed_at),
    reviewed_at: iso(row.reviewed_at),
    extracted: row.extracted,
    enrichment: row.enrichment,
    routing: row.routing,
    extraction_meta: row.extraction_meta,
    enrichment_meta: row.enrichment_meta,
    last_duplicate_at: iso(row.last_duplicate_at),
    events: events.map((e) => ({ ...e, at: iso(e.at)! })),
    deliveries: deliveries.map((d) => ({ ...d, at: iso(d.at)! })),
  };
}

export const FILTERABLE_STATUSES: LeadStatus[] = ["AUTO_QUALIFIED", "NEEDS_REVIEW", "APPROVED", "REJECTED", "PROCESSING"];

/** WHERE clause shared by the list and the CSV export so both show the same view. */
export function leadFilter(status: string | null, q: string | null): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (status && FILTERABLE_STATUSES.includes(status as LeadStatus)) {
    params.push(status);
    clauses.push(`status = $${params.length}`);
  }
  const term = q?.trim().slice(0, 100);
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const p = `$${params.length}`;
    clauses.push(
      `(raw_text ILIKE ${p} OR extracted->>'email' ILIKE ${p} OR extracted->>'company_name' ILIKE ${p} OR extracted->>'contact_name' ILIKE ${p} OR extracted->>'company_domain' ILIKE ${p} OR id ILIKE ${p})`,
    );
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export async function listLeads(db: Db, opts: { status: string | null; q: string | null; limit: number; offset: number }) {
  const { where, params } = leadFilter(opts.status, opts.q);
  const rows = await db.query<LeadRow>(
    `SELECT * FROM leads ${where} ORDER BY created_at DESC, id DESC LIMIT ${Math.min(200, Math.max(1, opts.limit))} OFFSET ${Math.max(0, opts.offset)}`,
    params,
  );
  return rows.map(toSummary);
}

export async function countByStatus(db: Db): Promise<Record<string, number>> {
  const rows = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM leads GROUP BY status`);
  const counts: Record<string, number> = { ALL: 0 };
  for (const r of rows) {
    counts[r.status] = r.n;
    counts.ALL += r.n;
  }
  return counts;
}
