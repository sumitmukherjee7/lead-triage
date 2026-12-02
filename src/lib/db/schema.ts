/**
 * Database schema. Every statement is idempotent (IF NOT EXISTS) and runs once
 * per server instance inside a transaction guarded by an advisory lock, so
 * concurrent cold starts cannot race each other on CREATE TABLE.
 */
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS leads (
    id                TEXT PRIMARY KEY,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at      TIMESTAMPTZ,
    reviewed_at       TIMESTAMPTZ,
    channel           TEXT NOT NULL,
    source            TEXT NOT NULL,
    raw_text          TEXT NOT NULL,
    content_hash      TEXT NOT NULL,
    external_id       TEXT,
    batch_id          TEXT,
    status            TEXT NOT NULL,
    extracted         JSONB,
    enrichment        JSONB,
    routing_reason    TEXT,
    routing           JSONB,
    extraction_meta   JSONB,
    enrichment_meta   JSONB,
    webhook_status    TEXT,
    webhook_last_at   TIMESTAMPTZ,
    duplicate_count   INT NOT NULL DEFAULT 0,
    last_duplicate_at TIMESTAMPTZ,
    CONSTRAINT leads_content_hash_key UNIQUE (content_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS leads_created_idx ON leads (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS leads_status_created_idx ON leads (status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS lead_events (
    id          BIGSERIAL PRIMARY KEY,
    lead_id     TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    step        TEXT NOT NULL,
    level       TEXT NOT NULL DEFAULT 'info',
    message     TEXT NOT NULL,
    duration_ms INT,
    data        JSONB
  )`,
  `CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events (lead_id, id)`,

  `CREATE TABLE IF NOT EXISTS batches (
    id                 TEXT PRIMARY KEY,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    filename           TEXT,
    status             TEXT NOT NULL DEFAULT 'queued',
    total_rows         INT NOT NULL DEFAULT 0,
    warnings           JSONB NOT NULL DEFAULT '[]'::jsonb,
    worker_lease_until TIMESTAMPTZ,
    started_at         TIMESTAMPTZ,
    completed_at       TIMESTAMPTZ
  )`,

  `CREATE TABLE IF NOT EXISTS batch_rows (
    batch_id    TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    row_number  INT NOT NULL,
    line_number INT,
    external_id TEXT,
    source      TEXT,
    raw_text    TEXT,
    status      TEXT NOT NULL,
    error       TEXT,
    warnings    JSONB NOT NULL DEFAULT '[]'::jsonb,
    lead_id     TEXT,
    lead_status TEXT,
    attempts    INT NOT NULL DEFAULT 0,
    deferrals   INT NOT NULL DEFAULT 0,
    lease_until TIMESTAMPTZ,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (batch_id, row_number)
  )`,
  `ALTER TABLE batch_rows ADD COLUMN IF NOT EXISTS deferrals INT NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS batch_rows_status_idx ON batch_rows (batch_id, status)`,

  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id               BIGSERIAL PRIMARY KEY,
    lead_id          TEXT REFERENCES leads(id) ON DELETE CASCADE,
    at               TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    trigger          TEXT NOT NULL,
    target           TEXT,
    attempt          INT NOT NULL,
    success          BOOLEAN NOT NULL,
    status_code      INT,
    duration_ms      INT,
    error            TEXT,
    response_excerpt TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS webhook_deliveries_lead_idx ON webhook_deliveries (lead_id, id)`,

  `CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value      JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS rate_limits (
    bucket     TEXT PRIMARY KEY,
    count      INT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS llm_buckets (
    name       TEXT PRIMARY KEY,
    tokens     DOUBLE PRECISION NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  )`,
];
