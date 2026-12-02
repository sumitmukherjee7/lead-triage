import "server-only";
import { getDb, type Db } from "@/lib/db";
import { contentHash } from "@/lib/ingest/dedupe";
import { enrichLead } from "@/lib/enrich";
import { extractLead, failedOnlyOnRateLimits, type ExtractionOutcome, type ExtractOptions } from "@/lib/llm/extract";
import { finalizeExtraction } from "@/lib/llm/grounding";
import { detectPromptInjection, hasMeaningfulText, heuristicExtraction, spamMarkers } from "@/lib/llm/heuristics";
import { claimStaleProcessing, getLead, getLeadByHash, insertProcessingLead, newId, recordDuplicate, saveLeadResult, toIngestResponse } from "@/lib/leads";
import { routeLead } from "@/lib/routing";
import { recordEvent, Trace } from "@/lib/trace";
import type { Channel, IngestResponse, Source } from "@/lib/types";

export interface IngestRequest {
  source: Source;
  raw_text: string;
  channel: Channel;
  external_id?: string | null;
  batch_id?: string | null;
  warnings?: string[];
}

export type IngestOutcome =
  | { kind: "created"; response: IngestResponse; webhookPending: boolean }
  | { kind: "duplicate"; response: IngestResponse; duplicateOf: string }
  | { kind: "in_progress"; leadId: string };

export interface IngestOptions {
  baseUrl?: string;
  llm?: ExtractOptions;
  /** How long a duplicate request waits for the original to finish processing. */
  duplicateWaitMs?: number;
  /**
   * Batch only: when every LLM provider is rate-limited, abort with
   * DeferredLeadError (and remove the half-made lead) instead of saving
   * fallback fields, so the worker can requeue the row and retry it later.
   */
  deferOnRateLimit?: boolean;
}

/** Thrown when processing was postponed because all LLM providers are rate-limited. */
export class DeferredLeadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeferredLeadError";
  }
}

/** A lead still PROCESSING after this long is assumed abandoned (its function was killed). */
const STALE_PROCESSING_SECONDS = 150;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Single entry point for all three channels (UI form, CSV batch, webhook).
 * The lead row is written *before* any external call, so a crash or timeout
 * can never lose it: the worst case is a row left in PROCESSING, which the
 * next identical submission (or the batch worker) takes over.
 */
export async function ingestLead(req: IngestRequest, opts: IngestOptions = {}): Promise<IngestOutcome> {
  const db = await getDb();
  const hash = contentHash(req.raw_text);
  const id = newId("lead");

  const inserted = await insertProcessingLead(db, {
    id,
    channel: req.channel,
    source: req.source,
    raw_text: req.raw_text,
    content_hash: hash,
    external_id: req.external_id ?? null,
    batch_id: req.batch_id ?? null,
  });

  if (inserted) {
    let response: IngestResponse;
    try {
      response = await runPipeline(db, id, req, hash, opts);
    } catch (err) {
      // Postponed: drop the PROCESSING row so the retry starts clean and nobody sees a phantom lead.
      if (err instanceof DeferredLeadError) await db.query(`DELETE FROM leads WHERE id = $1 AND status = 'PROCESSING'`, [id]).catch(() => {});
      throw err;
    }
    return { kind: "created", response, webhookPending: response.status === "AUTO_QUALIFIED" };
  }

  // Duplicate of an existing lead (same normalised text, any channel).
  const existing = await getLeadByHash(db, hash);
  if (!existing) throw new Error("dedupe conflict but original lead not found");

  if (existing.status === "PROCESSING") {
    if (await claimStaleProcessing(db, existing.id, STALE_PROCESSING_SECONDS)) {
      await recordEvent(db, existing.id, "recovery", "warn", `Lead was stuck in PROCESSING for over ${STALE_PROCESSING_SECONDS}s; re-running the pipeline (triggered by a duplicate submission via ${req.channel}).`);
      const response = await runPipeline(db, existing.id, req, hash, { ...opts, deferOnRateLimit: false });
      return { kind: "created", response, webhookPending: response.status === "AUTO_QUALIFIED" };
    }
    const waitUntil = Date.now() + (opts.duplicateWaitMs ?? 30_000);
    while (Date.now() < waitUntil) {
      await sleep(1_000);
      const row = await getLead(db, existing.id);
      if (row && row.status !== "PROCESSING") {
        await noteDuplicate(db, existing.id, req);
        return { kind: "duplicate", response: toIngestResponse(row, true, opts.baseUrl), duplicateOf: row.id };
      }
    }
    await noteDuplicate(db, existing.id, req);
    return { kind: "in_progress", leadId: existing.id };
  }

  await noteDuplicate(db, existing.id, req);
  return { kind: "duplicate", response: toIngestResponse(existing, true, opts.baseUrl), duplicateOf: existing.id };
}

async function noteDuplicate(db: Db, leadId: string, req: IngestRequest) {
  await recordDuplicate(db, leadId);
  await recordEvent(
    db,
    leadId,
    "duplicate",
    "info",
    `Duplicate submission via ${req.channel} (source: ${req.source}) matched this lead; not reprocessed and no webhook re-sent.`,
    { channel: req.channel, source: req.source, external_id: req.external_id ?? null, batch_id: req.batch_id ?? null },
  );
}

/** Re-runs extraction → enrichment → routing for an existing lead (review "Re-run" button). */
export async function rerunLead(leadId: string, opts: IngestOptions = {}): Promise<IngestResponse | null> {
  const db = await getDb();
  const row = await getLead(db, leadId);
  if (!row) return null;
  await db.query(`UPDATE leads SET status = 'PROCESSING', updated_at = now() WHERE id = $1`, [leadId]);
  await recordEvent(db, leadId, "rerun", "info", "Pipeline re-run requested by a reviewer.");
  return runPipeline(
    db,
    leadId,
    { source: row.source, raw_text: row.raw_text, channel: row.channel, external_id: row.external_id, batch_id: row.batch_id },
    row.content_hash,
    opts,
  );
}

async function runPipeline(db: Db, id: string, req: IngestRequest, hash: string, opts: IngestOptions): Promise<IngestResponse> {
  const trace = new Trace();
  const pipelineStarted = Date.now();
  try {
    trace.info("received", `Received via ${req.channel} (source: ${req.source}, ${req.raw_text.length} chars)`, {
      channel: req.channel,
      source: req.source,
      external_id: req.external_id ?? null,
      batch_id: req.batch_id ?? null,
      content_hash: hash.slice(0, 16),
    });
    if (req.warnings?.length) trace.warn("received", `Input warnings: ${req.warnings.join("; ")}`);

    // 1. Deterministic screening (cheap, before spending LLM quota).
    const meaningful = hasMeaningfulText(req.raw_text);
    const injection = detectPromptInjection(req.raw_text);
    const spam = spamMarkers(req.raw_text);
    if (injection.length) trace.warn("screening", `Possible prompt-injection attempt: ${injection.join("; ")}`, { signals: injection });
    if (spam.length) trace.info("screening", `Spam markers found: ${spam.join(", ")}`, { markers: spam });
    await trace.flush(db, id);

    // 2. LLM extraction (skipped for input with no words at all).
    let extraction: ExtractionOutcome | null = null;
    let llmData;
    if (!meaningful) {
      trace.warn("extraction", "Input has no meaningful text (only symbols/digits/emoji); LLM extraction skipped.");
      llmData = { ...heuristicExtraction(req.raw_text), summary: "Input contains no meaningful text.", has_business_request: false };
    } else {
      extraction = await extractLead(req.raw_text, req.source, { db, ...opts.llm });
      const attemptsText = extraction.attempts.map((a) => `${a.model} → ${a.outcome}${a.status ? ` (${a.status})` : ""}`).join(", ");
      if (opts.deferOnRateLimit && failedOnlyOnRateLimits(extraction)) {
        throw new DeferredLeadError(`all LLM providers are rate-limited (${attemptsText})`);
      }
      if (extraction.ok) {
        trace.info("extraction", `Extracted with ${extraction.model} after ${extraction.attempts.length} attempt(s)`, {
          attempts: extraction.attempts,
          truncated_input: extraction.truncated_input,
          raw_output: extraction.raw_output,
        }, extraction.total_ms);
        if (extraction.repairs.length) trace.warn("validation", `Model output repaired before validation: ${extraction.repairs.join("; ")}`, { repairs: extraction.repairs });
        else trace.info("validation", "Model output passed strict schema validation without repairs.");
      } else {
        trace.error("extraction", `All LLM providers failed (${attemptsText || "none configured"}): ${extraction.error}. Falling back to deterministic extraction.`, {
          attempts: extraction.attempts,
          raw_output: extraction.raw_output,
        }, extraction.total_ms);
      }
      llmData = extraction.data;
    }

    // 3. Grounding / normalisation (anti-hallucination).
    const { extracted, notes } = finalizeExtraction(llmData, req.raw_text, req.source);
    if (notes.length) trace.warn("grounding", `${notes.length} correction(s) applied to extracted fields`, { notes });
    else trace.info("grounding", "All extracted values are grounded in the message text.");

    // 4. Live enrichment.
    const enr = await enrichLead(extracted);
    const { mx, website } = enr.meta;
    if (mx) {
      trace.add(
        "enrichment.mx",
        mx.valid ? "info" : "warn",
        mx.valid ? `MX ok for ${mx.domain}: ${mx.mx.slice(0, 3).join(", ")} (via ${mx.via})` : `MX check for ${mx.domain}: ${mx.error}`,
        mx,
        mx.duration_ms,
      );
    }
    if (website) {
      trace.add(
        "enrichment.website",
        website.live ? "info" : "warn",
        website.live
          ? `Website ${website.final_url} is live (HTTP ${website.status_code})${website.title ? ` — "${website.title}"` : ""}`
          : `Website ${website.domain}: ${website.error}`,
        website,
        website.duration_ms,
      );
    }
    for (const s of enr.meta.skipped) trace.info("enrichment", s);
    if (enr.enrichment.is_free_email) trace.info("enrichment", `${enr.meta.email_domain} is a free/personal email provider`);

    // 5. Deterministic routing.
    const decision = routeLead({
      extracted,
      enrichment: enr.enrichment,
      hasBusinessRequest: llmData.has_business_request,
      llmFailed: !!extraction && !extraction.ok,
      llmError: extraction?.error ?? null,
      meaningfulText: meaningful,
      injectionSignals: injection,
      mx: mx ? { valid: mx.valid, lookupFailed: mx.lookup_failed, error: mx.error } : null,
      website: website ? { live: website.live, error: website.error } : null,
      disposableEmail: enr.meta.disposable_email,
    });
    trace.add("routing", decision.status === "REJECTED" ? "warn" : "info", `${decision.status} (${decision.rule}): ${decision.reason}`, {
      rule: decision.rule,
      checks: decision.checks,
    });

    await saveLeadResult(db, id, {
      status: decision.status,
      extracted,
      enrichment: enr.enrichment,
      routing_reason: decision.reason,
      routing: { rule: decision.rule, checks: decision.checks },
      extraction_meta: extraction
        ? { ok: extraction.ok, model: extraction.model, attempts: extraction.attempts, repairs: extraction.repairs, error: extraction.error, truncated_input: extraction.truncated_input, has_business_request: llmData.has_business_request, raw_output: extraction.raw_output }
        : { ok: false, skipped: "no meaningful text" },
      enrichment_meta: enr.meta,
      webhook_status: decision.status === "AUTO_QUALIFIED" ? "PENDING" : null,
    });
    trace.info("completed", `Pipeline finished in ${Date.now() - pipelineStarted} ms`, undefined, Date.now() - pipelineStarted);
    await trace.flush(db, id);

    const row = await getLead(db, id);
    return toIngestResponse(row!, false, opts.baseUrl);
  } catch (err) {
    if (err instanceof DeferredLeadError) throw err;
    // Unexpected failure (e.g. database hiccup): keep the lead visible for a human.
    const message = (err as Error).message?.slice(0, 300) ?? String(err);
    trace.error("pipeline", `Unexpected pipeline error: ${message}`);
    try {
      await db.query(
        `UPDATE leads SET status = 'NEEDS_REVIEW', routing_reason = $2, updated_at = now() WHERE id = $1 AND status = 'PROCESSING'`,
        [id, `Needs review: the pipeline crashed (${message}); re-run it from the dashboard.`],
      );
      await trace.flush(db, id);
    } catch {
      /* database unavailable — the PROCESSING row is recovered by the stale-lead takeover */
    }
    throw err;
  }
}
