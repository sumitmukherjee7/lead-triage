import "server-only";
import { randomUUID } from "node:crypto";
import { getDb, json, type Db } from "@/lib/db";
import { assertSafeUrl, safeRequest, SafeFetchError } from "@/lib/enrich/safeFetch";
import { getLead, type LeadRow } from "@/lib/leads";
import { recordEvent } from "@/lib/trace";

export type WebhookTrigger = "auto_qualified" | "approved" | "manual_retry" | "test";

const WEBHOOK_PORTS = [80, 443, 8080, 8443];
const ATTEMPT_TIMEOUT_MS = 8_000;

export interface DeliveryAttemptResult {
  attempt: number;
  success: boolean;
  status_code: number | null;
  duration_ms: number;
  error: string | null;
  response_excerpt: string | null;
}

export interface DeliveryResult {
  delivered: boolean;
  configured: boolean;
  target: string | null;
  attempts: DeliveryAttemptResult[];
  error: string | null;
}

// ---------- settings ----------

export async function getWebhookUrl(db: Db): Promise<string | null> {
  const rows = await db.query<{ value: { url?: string } }>(`SELECT value FROM app_settings WHERE key = 'webhook_url'`);
  return rows[0]?.value?.url ?? null;
}

export async function setWebhookUrl(db: Db, url: string | null) {
  if (!url) {
    await db.query(`DELETE FROM app_settings WHERE key = 'webhook_url'`);
    return;
  }
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('webhook_url', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [json({ url })],
  );
}

/** Validates a user-supplied destination with the same SSRF policy as enrichment. */
export function validateWebhookUrl(input: unknown): { ok: true; url: string } | { ok: false; message: string } {
  if (typeof input !== "string" || !input.trim()) return { ok: false, message: "url must be a non-empty string" };
  const raw = input.trim();
  if (raw.length > 2000) return { ok: false, message: "url is too long (max 2000 characters)" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "url is not a valid absolute URL (e.g. https://webhook.site/...)" };
  }
  try {
    assertSafeUrl(url, { allowedPorts: WEBHOOK_PORTS });
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  return { ok: true, url: url.href };
}

/**
 * Webhook URLs are secrets (Slack/Discord embed a token in the path), and the
 * dashboard is public, so they are only ever shown masked.
 */
export function maskUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    const shown = parts.slice(0, 2).join("/");
    const hidden = parts.length > 2 ? "/…" + (parts[parts.length - 1].slice(-4) ? `${parts[parts.length - 1].slice(-4)}` : "") : "";
    return `${u.protocol}//${u.host}/${shown}${hidden}`;
  } catch {
    return "(invalid url)";
  }
}

// ---------- payloads ----------

export function buildLeadPayload(lead: LeadRow, trigger: Exclude<WebhookTrigger, "manual_retry">) {
  return {
    event: trigger === "approved" ? "lead.approved" : trigger === "test" ? "lead.test" : "lead.qualified",
    trigger,
    delivery_id: randomUUID(),
    sent_at: new Date().toISOString(),
    lead: {
      lead_id: lead.id,
      status: lead.status,
      source: lead.source,
      channel: lead.channel,
      external_id: lead.external_id,
      received_at: new Date(lead.created_at).toISOString(),
      extracted: lead.extracted,
      enrichment: lead.enrichment,
      routing_reason: lead.routing_reason,
      raw_text: lead.raw_text,
    },
  };
}

type Payload = ReturnType<typeof buildLeadPayload>;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function targetKind(url: string): "discord" | "slack" | "generic" {
  try {
    const u = new URL(url);
    if (/(^|\.)discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "discord";
    if (u.hostname === "hooks.slack.com") return "slack";
  } catch {
    /* fallthrough */
  }
  return "generic";
}

/**
 * Discord and Slack reject arbitrary JSON (they need `content`/`text`), so the
 * structured lead is rendered for them; every other target gets the raw JSON.
 * Mentions are disabled so lead text cannot ping @everyone / <!channel>.
 */
export function formatForTarget(url: string, payload: Payload): string {
  const kind = targetKind(url);
  const x = payload.lead.extracted;
  const who = x?.contact_name || x?.email || "Unknown sender";
  const company = x?.company_name || x?.company_domain || "unknown company";
  const headline = `${payload.trigger === "approved" ? "Approved" : payload.trigger === "test" ? "Test" : "Auto-qualified"} lead: ${who} (${company})`;
  if (kind === "discord") {
    return JSON.stringify({
      username: "Lead Triage",
      content: clip(headline, 1900),
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: clip(company, 250),
          description: clip(x?.summary ?? "", 4000),
          fields: [
            { name: "Email", value: clip(x?.email ?? "—", 1000), inline: true },
            { name: "Intent", value: x?.intent ?? "—", inline: true },
            { name: "Urgency", value: x?.urgency ?? "—", inline: true },
            { name: "Budget", value: clip(x?.budget ?? "—", 1000), inline: true },
            { name: "Confidence", value: String(x?.confidence_score ?? "—"), inline: true },
            { name: "Lead ID", value: payload.lead.lead_id, inline: true },
            { name: "Routing", value: clip(payload.lead.routing_reason ?? "—", 1000) },
          ],
        },
      ],
    });
  }
  if (kind === "slack") {
    const lines = [
      `*${slackEscape(headline)}*`,
      slackEscape(x?.summary ?? ""),
      `Email: ${slackEscape(x?.email ?? "—")} · Intent: ${x?.intent ?? "—"} · Urgency: ${x?.urgency ?? "—"} · Budget: ${slackEscape(x?.budget ?? "—")}`,
      `Routing: ${slackEscape(payload.lead.routing_reason ?? "—")}`,
      `Lead ID: ${payload.lead.lead_id}`,
    ];
    return JSON.stringify({ text: clip(lines.join("\n"), 3500) });
  }
  return JSON.stringify(payload);
}

// ---------- delivery ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function attemptOnce(url: string, body: string, payload: Payload, attempt: number): Promise<DeliveryAttemptResult> {
  const t0 = Date.now();
  try {
    const res = await safeRequest(url, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-lead-id": payload.lead.lead_id,
        "x-delivery-id": payload.delivery_id,
        "idempotency-key": `${payload.lead.lead_id}:${payload.trigger}`,
      },
      timeoutMs: ATTEMPT_TIMEOUT_MS,
      allowedPorts: WEBHOOK_PORTS,
      maxBodyBytes: 16 * 1024,
    });
    const success = res.status >= 200 && res.status < 300;
    return {
      attempt,
      success,
      status_code: res.status,
      duration_ms: Date.now() - t0,
      error: success ? null : `destination responded HTTP ${res.status}${res.status >= 300 && res.status < 400 ? " (redirects are not followed for POST)" : ""}`,
      response_excerpt: res.body ? clip(res.body.replace(/\s+/g, " ").trim(), 300) : null,
    };
  } catch (err) {
    const e = err as SafeFetchError;
    return { attempt, success: false, status_code: null, duration_ms: Date.now() - t0, error: `${e.code ?? "ERROR"}: ${e.message}`, response_excerpt: null };
  }
}

const retryable = (r: DeliveryAttemptResult) => r.status_code === null || r.status_code === 408 || r.status_code === 429 || r.status_code >= 500;

/**
 * POSTs the lead to the configured destination with up to `maxAttempts`
 * tries (backoff 1s, 3s) for network errors, timeouts, 408/429 and 5xx.
 * Every attempt is stored in webhook_deliveries and summarised in the trace;
 * the lead's webhook_status drives the dashboard's "Retry webhook" button.
 */
export async function deliverLeadWebhook(leadId: string, trigger: Exclude<WebhookTrigger, "test">, maxAttempts = 3): Promise<DeliveryResult> {
  const db = await getDb();
  const lead = await getLead(db, leadId);
  if (!lead) return { delivered: false, configured: false, target: null, attempts: [], error: "lead not found" };

  const url = await getWebhookUrl(db);
  if (!url) {
    await db.query(`UPDATE leads SET webhook_status = 'NOT_CONFIGURED', webhook_last_at = now() WHERE id = $1`, [leadId]);
    await recordEvent(db, leadId, "webhook", "warn", "Outbound webhook not sent: no destination URL is configured (Settings → Outbound webhook). Use “Retry webhook” after configuring one.");
    return { delivered: false, configured: false, target: null, attempts: [], error: "no webhook URL configured" };
  }

  // A manual resend repeats the lead's original event (same event, message and
  // Idempotency-Key, so receivers can drop the copy); the log still says manual_retry.
  const event = trigger === "manual_retry" ? (lead.status === "APPROVED" ? "approved" : "auto_qualified") : trigger;
  const payload = buildLeadPayload(lead, event);
  const body = formatForTarget(url, payload);
  const target = maskUrl(url);
  const attempts: DeliveryAttemptResult[] = [];
  const backoff = [0, 1_000, 3_000];

  for (let i = 1; i <= maxAttempts; i++) {
    if (i > 1) await sleep(backoff[i - 1] ?? 3_000);
    const r = await attemptOnce(url, body, payload, i);
    attempts.push(r);
    await db.query(
      `INSERT INTO webhook_deliveries (lead_id, trigger, target, attempt, success, status_code, duration_ms, error, response_excerpt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [leadId, trigger, target, i, r.success, r.status_code, r.duration_ms, r.error, r.response_excerpt],
    );
    if (r.success || !retryable(r)) break;
  }

  const last = attempts[attempts.length - 1];
  const delivered = !!last?.success;
  await db.query(`UPDATE leads SET webhook_status = $2, webhook_last_at = now() WHERE id = $1`, [leadId, delivered ? "DELIVERED" : "FAILED"]);
  await recordEvent(
    db,
    leadId,
    "webhook",
    delivered ? "info" : "error",
    delivered
      ? `Webhook (${trigger}) delivered to ${target}: HTTP ${last.status_code} after ${attempts.length} attempt(s)`
      : `Webhook (${trigger}) to ${target} failed after ${attempts.length} attempt(s): ${last?.error}`,
    { target, attempts },
    attempts.reduce((s, a) => s + a.duration_ms, 0),
  );
  return { delivered, configured: true, target, attempts, error: delivered ? null : last?.error ?? "unknown error" };
}

/** Sends a sample payload so the user can check the destination from Settings. */
export async function sendTestWebhook(): Promise<DeliveryResult> {
  const db = await getDb();
  const url = await getWebhookUrl(db);
  if (!url) return { delivered: false, configured: false, target: null, attempts: [], error: "no webhook URL configured" };
  const sample = {
    id: "lead_test",
    status: "AUTO_QUALIFIED",
    source: "email",
    channel: "ui",
    external_id: null,
    created_at: new Date(),
    extracted: {
      contact_name: "Test Lead", email: "test@example.com", company_name: "Example Co", company_domain: "example.com",
      intent: "SALES", urgency: "LOW", budget: null, summary: "Test delivery from the Lead Triage settings panel.",
      confidence_score: 1, missing_fields: ["budget"],
    },
    enrichment: null,
    routing_reason: "Test event — not a real lead.",
    raw_text: "This is a test webhook delivery.",
  } as unknown as LeadRow;
  const payload = buildLeadPayload(sample, "test");
  const r = await attemptOnce(url, formatForTarget(url, payload), payload, 1);
  await db.query(
    `INSERT INTO webhook_deliveries (lead_id, trigger, target, attempt, success, status_code, duration_ms, error, response_excerpt)
     VALUES (NULL, 'test', $1, 1, $2, $3, $4, $5, $6)`,
    [maskUrl(url), r.success, r.status_code, r.duration_ms, r.error, r.response_excerpt],
  );
  return { delivered: r.success, configured: true, target: maskUrl(url), attempts: [r], error: r.error };
}
