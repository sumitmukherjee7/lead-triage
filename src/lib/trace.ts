import "server-only";
import type { Db } from "@/lib/db";

export type TraceLevel = "info" | "warn" | "error";

interface PendingEvent {
  at: Date;
  step: string;
  level: TraceLevel;
  message: string;
  duration_ms: number | null;
  data: unknown;
}

/**
 * Collects the execution trace of one lead and writes it to `lead_events` in
 * batches (one multi-row INSERT per flush) to keep DB round-trips low.
 */
export class Trace {
  private pending: PendingEvent[] = [];

  add(step: string, level: TraceLevel, message: string, data?: unknown, durationMs?: number | null) {
    this.pending.push({ at: new Date(), step, level, message: message.slice(0, 2000), duration_ms: durationMs ?? null, data: data ?? null });
  }
  info(step: string, message: string, data?: unknown, durationMs?: number | null) {
    this.add(step, "info", message, data, durationMs);
  }
  warn(step: string, message: string, data?: unknown, durationMs?: number | null) {
    this.add(step, "warn", message, data, durationMs);
  }
  error(step: string, message: string, data?: unknown, durationMs?: number | null) {
    this.add(step, "error", message, data, durationMs);
  }

  async flush(db: Db, leadId: string): Promise<void> {
    if (this.pending.length === 0) return;
    const events = this.pending;
    this.pending = [];
    const params: unknown[] = [];
    const rows = events.map((e) => {
      const base = params.length;
      params.push(leadId, e.at.toISOString(), e.step, e.level, e.message, e.duration_ms, JSON.stringify(e.data));
      return `($${base + 1}, $${base + 2}::timestamptz, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}::jsonb)`;
    });
    await db.query(
      `INSERT INTO lead_events (lead_id, at, step, level, message, duration_ms, data) VALUES ${rows.join(", ")}`,
      params,
    );
  }
}

/** Records a single event immediately (used outside the pipeline: reviews, webhooks). */
export async function recordEvent(db: Db, leadId: string, step: string, level: TraceLevel, message: string, data?: unknown, durationMs?: number | null) {
  const t = new Trace();
  t.add(step, level, message, data, durationMs);
  await t.flush(db, leadId);
}
