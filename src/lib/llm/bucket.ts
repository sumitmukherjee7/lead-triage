import "server-only";
import type { Db } from "@/lib/db";

const BURST = 3;
const ensured = new Set<string>();

/**
 * Global token bucket shared by every serverless instance (one row per
 * provider:model in Postgres). A single conditional UPDATE refills the bucket
 * based on elapsed time and takes a token only if one is available, so two
 * instances can never both spend the last token.
 */
export async function tryTakeToken(db: Db, name: string, rpm: number): Promise<boolean> {
  if (!ensured.has(name)) {
    await db.query(
      `INSERT INTO llm_buckets (name, tokens, updated_at) VALUES ($1, $2, clock_timestamp())
       ON CONFLICT (name) DO NOTHING`,
      [name, BURST],
    );
    ensured.add(name);
  }
  const rows = await db.query(
    `UPDATE llm_buckets
        SET tokens = LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - updated_at))::float8 * ($2::float8 / 60.0)) - 1,
            updated_at = clock_timestamp()
      WHERE name = $1
        AND LEAST($3::float8, tokens + EXTRACT(EPOCH FROM (clock_timestamp() - updated_at))::float8 * ($2::float8 / 60.0)) >= 1
      RETURNING tokens`,
    [name, rpm, BURST],
  );
  return rows.length === 1;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits (up to maxWaitMs) for a token. Returns false if the budget would be
 * exceeded — the caller then fails over to the next provider instead of
 * queueing indefinitely. A DB error never blocks extraction: we fall back to
 * relying on the provider's own 429 + Retry-After handling.
 */
export async function acquireLlmToken(
  db: Db | null,
  name: string,
  rpm: number,
  maxWaitMs: number,
): Promise<{ acquired: boolean; waitedMs: number; note?: string }> {
  const started = Date.now();
  if (!db) return { acquired: true, waitedMs: 0, note: "no db: limiter bypassed" };
  const refillMs = Math.ceil(60_000 / rpm);
  for (;;) {
    try {
      if (await tryTakeToken(db, name, rpm)) return { acquired: true, waitedMs: Date.now() - started };
    } catch (err) {
      return { acquired: true, waitedMs: Date.now() - started, note: `limiter unavailable: ${(err as Error).message}` };
    }
    const waited = Date.now() - started;
    if (waited + refillMs / 2 > maxWaitMs) return { acquired: false, waitedMs: waited };
    await sleep(Math.min(refillMs / 2, maxWaitMs - waited) + Math.random() * 150);
  }
}
