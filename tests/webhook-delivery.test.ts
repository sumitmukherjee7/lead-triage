import { beforeAll, describe, expect, it, vi } from "vitest";
import { createPgliteDb, getDb, json, setDbForTests, type Db } from "@/lib/db";
import { deliverLeadWebhook, setWebhookUrl } from "@/lib/webhook";

// Capture outbound requests instead of sending them.
const sent = vi.hoisted(() => [] as { url: string; headers: Record<string, string>; body: string }[]);
vi.mock("@/lib/enrich/safeFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/enrich/safeFetch")>()),
  safeRequest: async (url: string, opts: { headers?: Record<string, string>; body?: string }) => {
    sent.push({ url, headers: opts.headers ?? {}, body: opts.body ?? "" });
    return { status: 204, headers: {}, body: "", finalUrl: url, redirects: [], remoteAddress: null, durationMs: 1 };
  },
}));

const SECRET = "SECRETtoken123";
let db: Db;

beforeAll(async () => {
  setDbForTests(await createPgliteDb());
  db = await getDb();
  await setWebhookUrl(db, `https://discord.com/api/webhooks/1/${SECRET}`);
});

describe("webhook resend", () => {
  it.each([
    ["APPROVED", "approved", /^Approved lead/],
    ["AUTO_QUALIFIED", "auto_qualified", /^Auto-qualified lead/],
  ] as const)("repeats the original event and Idempotency-Key for a %s lead", async (status, event, headline) => {
    const id = `lead_${event}`;
    await db.query(
      `INSERT INTO leads (id, channel, source, raw_text, content_hash, status, extracted, routing_reason)
       VALUES ($1, 'api', 'email', $1, $1, $2, $3::jsonb, 'test')`,
      [id, status, json({ contact_name: "Dana", email: "dana@acme.io", company_name: "Acme", intent: "SALES", summary: "s", confidence_score: 0.9 })],
    );
    sent.length = 0;
    expect((await deliverLeadWebhook(id, event, 1)).delivered).toBe(true);
    expect((await deliverLeadWebhook(id, "manual_retry", 1)).delivered).toBe(true);

    expect(sent.map((s) => s.headers["idempotency-key"])).toEqual([`${id}:${event}`, `${id}:${event}`]);
    expect(JSON.parse(sent[1].body).content).toMatch(headline);
    const log = await db.query<{ trigger: string; target: string }>(
      `SELECT trigger, target FROM webhook_deliveries WHERE lead_id = $1 ORDER BY id`,
      [id],
    );
    expect(log.map((r) => r.trigger)).toEqual([event, "manual_retry"]);

    // The Discord token never reaches the public delivery log or the trace.
    const events = await db.query(`SELECT message, data FROM lead_events WHERE lead_id = $1`, [id]);
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify([log, events])).not.toContain(SECRET);
  });
});
