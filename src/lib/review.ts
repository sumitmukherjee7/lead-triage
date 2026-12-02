import "server-only";
import { z } from "zod";
import { json, type Db } from "@/lib/db";
import { enrichLead } from "@/lib/enrich";
import { isValidEmail, normalizeDomain } from "@/lib/llm/grounding";
import { getLead } from "@/lib/leads";
import { recordEvent } from "@/lib/trace";
import { INTENTS, OPTIONAL_FIELDS, URGENCIES, type Extracted, type OptionalField } from "@/lib/types";

const nullableText = (max: number) =>
  z
    .union([z.string(), z.null()])
    .transform((v) => (v === null ? null : v.replace(/\s+/g, " ").trim() || null))
    .refine((v) => v === null || v.length <= max, `must be at most ${max} characters`);

/** Fields a reviewer may edit. confidence_score stays the model's own value. */
export const ReviewEditSchema = z
  .object({
    contact_name: nullableText(120),
    email: nullableText(254).refine((v) => v === null || isValidEmail(v.toLowerCase()), "must be a valid email address"),
    company_name: nullableText(120),
    company_domain: nullableText(253).refine((v) => v === null || normalizeDomain(v) !== null, "must be a public domain like acme.com"),
    intent: z.enum(INTENTS),
    urgency: z.enum(URGENCIES),
    budget: nullableText(100),
    summary: z.string().trim().min(1).max(500),
  })
  .partial()
  .strict();

export type ReviewEdit = z.infer<typeof ReviewEditSchema>;

export class ReviewError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/**
 * Applies reviewer edits to a NEEDS_REVIEW lead. If the email or company
 * domain changed, the live enrichment is re-run so the reviewer approves with
 * fresh verification data. The status itself only changes via approve/reject.
 */
export async function editLead(db: Db, leadId: string, edit: ReviewEdit) {
  const lead = await getLead(db, leadId);
  if (!lead) throw new ReviewError(404, "NOT_FOUND", `Lead ${leadId} not found.`);
  if (lead.status !== "NEEDS_REVIEW") {
    throw new ReviewError(409, "NOT_IN_REVIEW", `Only leads in NEEDS_REVIEW can be edited (current status: ${lead.status}).`);
  }
  const before = lead.extracted!;
  const next: Extracted = { ...before };
  const changes: { field: string; from: unknown; to: unknown }[] = [];
  for (const [key, raw] of Object.entries(edit) as [keyof ReviewEdit, unknown][]) {
    let value = raw;
    if (key === "email" && typeof value === "string") value = value.toLowerCase();
    if (key === "company_domain" && typeof value === "string") value = normalizeDomain(value);
    if ((before as unknown as Record<string, unknown>)[key] !== value) {
      changes.push({ field: key, from: (before as unknown as Record<string, unknown>)[key], to: value });
      (next as unknown as Record<string, unknown>)[key] = value;
    }
  }
  if (changes.length === 0) return { changed: false, reenriched: false };

  next.missing_fields = OPTIONAL_FIELDS.filter((f) => next[f] === null) as OptionalField[];
  const reenrich = changes.some((c) => c.field === "email" || c.field === "company_domain");
  let enrichment = lead.enrichment;
  let enrichmentMeta = lead.enrichment_meta;
  if (reenrich) {
    const r = await enrichLead(next);
    enrichment = r.enrichment;
    enrichmentMeta = r.meta;
  }
  await db.query(
    `UPDATE leads SET extracted = $2::jsonb, enrichment = $3::jsonb, enrichment_meta = $4::jsonb, updated_at = now() WHERE id = $1`,
    [leadId, json(next), json(enrichment), json(enrichmentMeta)],
  );
  await recordEvent(
    db,
    leadId,
    "review.edit",
    "info",
    `Reviewer edited ${changes.map((c) => c.field).join(", ")}${reenrich ? "; live enrichment re-run" : ""}`,
    { changes, enrichment: reenrich ? enrichment : undefined },
  );
  return { changed: true, reenriched: reenrich };
}

export async function decideLead(db: Db, leadId: string, decision: "APPROVED" | "REJECTED", note: string | null) {
  const rows = await db.query<{ id: string }>(
    `UPDATE leads SET status = $2, reviewed_at = now(), updated_at = now(),
            webhook_status = CASE WHEN $2 = 'APPROVED' THEN 'PENDING' ELSE webhook_status END
      WHERE id = $1 AND status = 'NEEDS_REVIEW'
      RETURNING id`,
    [leadId, decision],
  );
  if (rows.length === 0) {
    const lead = await getLead(db, leadId);
    if (!lead) throw new ReviewError(404, "NOT_FOUND", `Lead ${leadId} not found.`);
    throw new ReviewError(409, "NOT_IN_REVIEW", `Only leads in NEEDS_REVIEW can be ${decision.toLowerCase()} (current status: ${lead.status}).`);
  }
  await recordEvent(
    db,
    leadId,
    "review.decision",
    decision === "APPROVED" ? "info" : "warn",
    `Reviewer ${decision === "APPROVED" ? "approved" : "rejected"} the lead${note ? `: "${note}"` : ""}`,
    { decision, note },
  );
}
