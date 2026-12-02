import "server-only";
import { getDb, json, type Db } from "@/lib/db";
import { newId } from "@/lib/leads";
import type { ExtractOptions } from "@/lib/llm/extract";
import { DeferredLeadError, ingestLead } from "@/lib/pipeline";
import type { BatchRow, BatchRowStatus, BatchSummary, LeadStatus } from "@/lib/types";
import { deliverLeadWebhook } from "@/lib/webhook";
import type { ParsedCsvRow } from "./csv";

/** Rows processed in parallel by one batch worker. LLM calls are further throttled by the global token bucket. */
export const BATCH_CONCURRENCY = 3;
/** Stop claiming new rows after this long so in-flight rows (≤ ~90 s each) finish inside Vercel's 300 s limit. */
const WORKER_BUDGET_MS = 180_000;
const WORKER_LEASE_SECONDS = 45;
const ROW_LEASE_SECONDS = 120;
const MAX_ROW_ATTEMPTS = 3;
/** A row may be postponed this many times while every LLM provider is rate-limited; after that it is processed with fallbacks. */
const MAX_RATE_LIMIT_DEFERRALS = 4;
const RATE_LIMIT_BACKOFF_MS = 8_000;
/**
 * Batch rows are not interactive, so they wait longer for rate-limiter
 * tokens than a single API call does (10 s / 45 s); that keeps a 200-row
 * upload on the LLM instead of degrading rows to fallback extraction.
 */
const BATCH_LLM_OPTIONS: ExtractOptions = { budgetMs: 75_000, tokenWaitMs: 30_000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function createBatch(db: Db, filename: string | null, rows: ParsedCsvRow[], warnings: string[]): Promise<string> {
  const id = newId("batch");
  const params: unknown[] = [];
  const values = rows.map((r) => {
    const b = params.length;
    params.push(id, r.row_number, r.line_number, r.external_id, r.source, r.raw_text, r.status, r.error, json(r.warnings));
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}::jsonb)`;
  });
  await db.transaction([
    {
      text: `INSERT INTO batches (id, filename, status, total_rows, warnings) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      params: [id, filename?.slice(0, 200) ?? null, rows.some((r) => r.status === "queued") ? "queued" : "completed", rows.length, json(warnings)],
    },
    {
      text: `INSERT INTO batch_rows (batch_id, row_number, line_number, external_id, source, raw_text, status, error, warnings) VALUES ${values.join(", ")}`,
      params,
    },
  ]);
  if (!rows.some((r) => r.status === "queued")) {
    await db.query(`UPDATE batches SET completed_at = now() WHERE id = $1`, [id]);
  }
  return id;
}

interface ClaimedRow {
  row_number: number;
  source: string;
  raw_text: string;
  external_id: string | null;
  attempts: number;
  deferrals: number;
}

async function claimRow(db: Db, batchId: string): Promise<ClaimedRow | null> {
  const rows = await db.query<ClaimedRow>(
    `UPDATE batch_rows
        SET status = 'processing', attempts = attempts + 1, lease_until = now() + make_interval(secs => $2), updated_at = now()
      WHERE batch_id = $1 AND row_number = (
            SELECT row_number FROM batch_rows
             WHERE batch_id = $1 AND (status = 'queued' OR (status = 'processing' AND lease_until < now()))
             ORDER BY row_number
             LIMIT 1
             FOR UPDATE SKIP LOCKED)
      RETURNING row_number, source, raw_text, external_id, attempts, deferrals`,
    [batchId, ROW_LEASE_SECONDS],
  );
  return rows[0] ?? null;
}

async function finishRow(db: Db, batchId: string, rowNumber: number, status: BatchRowStatus, fields: { lead_id?: string | null; lead_status?: LeadStatus | null; error?: string | null }) {
  await db.query(
    `UPDATE batch_rows SET status = $3, lead_id = $4, lead_status = $5, error = $6, lease_until = NULL, updated_at = now()
      WHERE batch_id = $1 AND row_number = $2`,
    [batchId, rowNumber, status, fields.lead_id ?? null, fields.lead_status ?? null, fields.error ?? null],
  );
}

/** Puts a row back in the queue without counting the claim as an attempt. */
async function deferRow(db: Db, batchId: string, rowNumber: number, reason: string) {
  await db.query(
    `UPDATE batch_rows SET status = 'queued', attempts = GREATEST(attempts - 1, 0), deferrals = deferrals + 1, error = $3, lease_until = NULL, updated_at = now()
      WHERE batch_id = $1 AND row_number = $2`,
    [batchId, rowNumber, reason],
  );
}

export interface WorkerOptions {
  budgetMs?: number;
  concurrency?: number;
  llm?: ExtractOptions;
  baseUrl?: string;
  deliverWebhooks?: boolean;
  /** Pause after a rate-limit deferral (tests use 0). */
  backoffMs?: number;
}

/**
 * Drains a batch. Only one worker per batch holds the lease at a time; rows
 * are claimed with FOR UPDATE SKIP LOCKED and their own lease, so a worker
 * killed by the platform simply leaves rows that the next worker reclaims.
 * Each row runs through the exact same pipeline as a single lead, so a bad row
 * can only ever fail itself.
 */
export async function runBatch(batchId: string, opts: WorkerOptions = {}): Promise<{ processed: number; exit: string }> {
  const db = await getDb();
  const lease = await db.query(
    `UPDATE batches SET status = 'running', started_at = COALESCE(started_at, now()), worker_lease_until = now() + make_interval(secs => $2)
      WHERE id = $1 AND status <> 'completed' AND (worker_lease_until IS NULL OR worker_lease_until < now())
      RETURNING id`,
    [batchId, WORKER_LEASE_SECONDS],
  );
  if (lease.length === 0) return { processed: 0, exit: "another worker holds the lease or the batch is complete" };

  const deadline = Date.now() + (opts.budgetMs ?? WORKER_BUDGET_MS);
  let processed = 0;
  let exit = "drained";

  const worker = async () => {
    while (Date.now() < deadline) {
      const row = await claimRow(db, batchId);
      if (!row) return;
      try {
        const outcome = await ingestLead(
          { source: row.source as never, raw_text: row.raw_text, channel: "csv", external_id: row.external_id, batch_id: batchId },
          { llm: { ...BATCH_LLM_OPTIONS, ...opts.llm }, baseUrl: opts.baseUrl, deferOnRateLimit: row.deferrals < MAX_RATE_LIMIT_DEFERRALS },
        );
        if (outcome.kind === "created") {
          await finishRow(db, batchId, row.row_number, "done", { lead_id: outcome.response.lead_id, lead_status: outcome.response.status });
          if (outcome.webhookPending && opts.deliverWebhooks !== false) {
            await deliverLeadWebhook(outcome.response.lead_id, "auto_qualified").catch(() => {});
          }
        } else if (outcome.kind === "duplicate") {
          await finishRow(db, batchId, row.row_number, "duplicate", {
            lead_id: outcome.duplicateOf,
            lead_status: outcome.response.status,
            error: "Duplicate of an existing lead (not reprocessed)",
          });
        } else {
          await finishRow(db, batchId, row.row_number, "duplicate", { lead_id: outcome.leadId, error: "Identical lead is being processed by another request" });
        }
      } catch (err) {
        if (err instanceof DeferredLeadError) {
          // Back-pressure: requeue the row (not counted as a failed attempt) and back off before claiming more work.
          await deferRow(db, batchId, row.row_number, `Waiting for LLM capacity (postponed ${row.deferrals + 1}×): ${err.message.slice(0, 200)}`).catch(() => {});
          await sleep(opts.backoffMs ?? RATE_LIMIT_BACKOFF_MS);
          continue;
        }
        const message = (err as Error).message?.slice(0, 300) ?? String(err);
        const final = row.attempts >= MAX_ROW_ATTEMPTS;
        await finishRow(db, batchId, row.row_number, final ? "failed" : "queued", {
          error: final ? `Failed after ${row.attempts} attempts: ${message}` : `Attempt ${row.attempts} failed, will retry: ${message}`,
        }).catch(() => {});
      }
      processed++;
      await db.query(`UPDATE batches SET worker_lease_until = now() + make_interval(secs => $2) WHERE id = $1`, [batchId, WORKER_LEASE_SECONDS]).catch(() => {});
    }
    exit = "time budget reached; remaining rows resume on the next progress poll";
  };

  try {
    await Promise.all(Array.from({ length: opts.concurrency ?? BATCH_CONCURRENCY }, worker));
  } finally {
    await db.query(
      `UPDATE batches
          SET worker_lease_until = NULL,
              status = CASE WHEN EXISTS (SELECT 1 FROM batch_rows WHERE batch_id = $1 AND status IN ('queued', 'processing')) THEN status ELSE 'completed' END,
              completed_at = CASE WHEN EXISTS (SELECT 1 FROM batch_rows WHERE batch_id = $1 AND status IN ('queued', 'processing')) THEN NULL ELSE now() END
        WHERE id = $1`,
      [batchId],
    );
  }
  return { processed, exit };
}

/** True when the batch has unfinished rows and no live worker — the progress poll then restarts it. */
export async function needsResume(db: Db, batchId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM batches b
      WHERE b.id = $1 AND b.status <> 'completed'
        AND (b.worker_lease_until IS NULL OR b.worker_lease_until < now())
        AND EXISTS (SELECT 1 FROM batch_rows r WHERE r.batch_id = b.id AND (r.status = 'queued' OR (r.status = 'processing' AND r.lease_until < now())))`,
    [batchId],
  );
  return rows.length > 0;
}

interface BatchDbRow {
  id: string;
  created_at: Date;
  filename: string | null;
  status: BatchSummary["status"];
  total_rows: number;
  warnings: string[];
  started_at: Date | null;
  completed_at: Date | null;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function getBatch(db: Db, batchId: string): Promise<{ batch: BatchSummary; rows: BatchRow[] } | null> {
  const [b] = await db.query<BatchDbRow>(`SELECT * FROM batches WHERE id = $1`, [batchId]);
  if (!b) return null;
  const rows = await db.query<BatchRow & { raw_text: string | null }>(
    `SELECT row_number, line_number, external_id, source, raw_text, status, error, warnings, lead_id, lead_status, attempts
       FROM batch_rows WHERE batch_id = $1 ORDER BY row_number`,
    [batchId],
  );
  const counts: Record<BatchRowStatus, number> = { queued: 0, processing: 0, done: 0, duplicate: 0, invalid: 0, failed: 0 };
  const outcomes: Partial<Record<LeadStatus, number>> = {};
  for (const r of rows) {
    counts[r.status]++;
    if (r.status === "done" && r.lead_status) outcomes[r.lead_status] = (outcomes[r.lead_status] ?? 0) + 1;
  }
  return {
    batch: {
      id: b.id,
      created_at: iso(b.created_at)!,
      filename: b.filename,
      status: b.status,
      total_rows: b.total_rows,
      warnings: b.warnings ?? [],
      counts,
      outcomes,
      started_at: iso(b.started_at),
      completed_at: iso(b.completed_at),
    },
    rows: rows.map(({ raw_text, ...r }) => ({
      ...r,
      preview: raw_text ? raw_text.replace(/\s+/g, " ").slice(0, 120) : "",
      warnings: r.warnings ?? [],
    })),
  };
}

export async function listBatches(db: Db, limit = 10) {
  const ids = await db.query<{ id: string }>(`SELECT id FROM batches ORDER BY created_at DESC LIMIT $1`, [limit]);
  const out: BatchSummary[] = [];
  for (const { id } of ids) {
    const b = await getBatch(db, id);
    if (b) out.push(b.batch);
  }
  return out;
}
