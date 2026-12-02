import { beforeAll, describe, expect, it } from "vitest";
import { createPgliteDb, getDb, setDbForTests } from "@/lib/db";
import { parseLeadCsv } from "@/lib/batch/csv";
import { createBatch, getBatch, needsResume, runBatch } from "@/lib/batch/worker";
import { PROVIDERS, type ChainEntry } from "@/lib/llm/providers";
import { buildLeadPayload, formatForTarget, maskUrl, targetKind, validateWebhookUrl } from "@/lib/webhook";
import { csvCell, leadsToCsv } from "@/lib/csvExport";
import type { LeadRow } from "@/lib/leads";

const chain: ChainEntry[] = [{ provider: PROVIDERS.groq, model: "fake", apiKey: "k", name: "groq:fake" }];
let llmCalls = 0;
const fakeFetch = (async (_u: string | URL | Request, init?: RequestInit) => {
  llmCalls++;
  const msg: string = JSON.parse(String(init?.body)).messages[1].content;
  const spam = /FOLLOWERS/.test(msg);
  const content = JSON.stringify({
    contact_name: null, email: null, company_name: null, company_domain: null,
    intent: spam ? "SPAM" : /billing bug/.test(msg) ? "SUPPORT" : "SALES",
    urgency: "LOW", budget: null, summary: "test", confidence_score: 0.9, has_business_request: !spam,
  });
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}) as typeof fetch;

beforeAll(async () => {
  setDbForTests(await createPgliteDb());
  await getDb();
});

describe("batch worker", () => {
  it("processes queued rows concurrently and isolates invalid / duplicate rows", async () => {
    const csv = [
      "source,raw_text,external_id",
      'form,"BUY CHEAP FOLLOWERS NOW CLICK HERE!!!",r1',
      'dm,"looking for help with a billing bug on our account, no email attached",r2',
      "email,,r3",
      'email,"Need a quote for an AI receptionist for 3 dental clinics",r4',
      'dm,"need a quote for an AI receptionist for 3 dental clinics",r5',
      'form,"a perfectly fine lead with a broken quote at the end',
    ].join("\n");
    const parsed = parseLeadCsv(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const db = await getDb();
    const id = await createBatch(db, "test.csv", parsed.rows, parsed.warnings);
    expect(await needsResume(db, id)).toBe(true);

    const out = await runBatch(id, { llm: { chain, fetchImpl: fakeFetch, sleep: async () => {} }, deliverWebhooks: false });
    expect(out.processed).toBe(3);

    const b = await getBatch(db, id);
    expect(b!.batch.status).toBe("completed");
    expect(b!.batch.counts).toEqual({ queued: 0, processing: 0, done: 3, duplicate: 1, invalid: 2, failed: 0 });
    expect(b!.rows.map((r) => r.status)).toEqual(["done", "done", "invalid", "done", "duplicate", "invalid"]);
    expect(b!.rows[0].lead_status).toBe("REJECTED");
    expect(b!.rows[1].lead_status).toBe("NEEDS_REVIEW");
    expect(await needsResume(db, id)).toBe(false);

    // Uploading the same file again: every valid row is a duplicate of an existing lead, no LLM calls.
    const callsBefore = llmCalls;
    const again = await createBatch(db, "again.csv", parsed.rows, []);
    await runBatch(again, { llm: { chain, fetchImpl: fakeFetch }, deliverWebhooks: false });
    const b2 = await getBatch(db, again);
    expect(b2!.batch.counts.duplicate).toBe(4);
    expect(llmCalls).toBe(callsBefore);
  });
});

describe("batch back-pressure", () => {
  const okContent = JSON.stringify({
    contact_name: "Mia", email: null, company_name: null, company_domain: null,
    intent: "SALES", urgency: "LOW", budget: null, summary: "wants a quote", confidence_score: 0.6, has_business_request: true,
  });
  const rateLimited = () => new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429, headers: { "retry-after": "60" } });
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: okContent } }] }), { status: 200 });

  async function runOneRow(text: string, script: (() => Response)[]) {
    const fetchImpl = (async () => (script.shift() ?? rateLimited)()) as typeof fetch;
    const db = await getDb();
    const parsed = parseLeadCsv(`source,raw_text
email,"${text}"`);
    if (!parsed.ok) throw new Error(parsed.message);
    const id = await createBatch(db, "bp.csv", parsed.rows, []);
    // db: null bypasses the token bucket so the test does not wait for refills.
    await runBatch(id, { llm: { chain, fetchImpl, sleep: async () => {}, db: null }, deliverWebhooks: false, backoffMs: 0 });
    const [row] = await db.query<{ status: string; attempts: number; deferrals: number; lead_status: string | null }>(
      `SELECT status, attempts, deferrals, lead_status FROM batch_rows WHERE batch_id = $1`,
      [id],
    );
    return row;
  }

  it("requeues a row while every provider is rate-limited instead of saving fallback fields", async () => {
    const row = await runOneRow("Need a quote for a voice agent, about 40 calls a day", [rateLimited, ok]);
    expect(row).toMatchObject({ status: "done", deferrals: 1, attempts: 1, lead_status: "NEEDS_REVIEW" });
    const db = await getDb();
    const leads = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM leads WHERE raw_text LIKE 'Need a quote for a voice agent%'`);
    expect(leads[0].n).toBe(1); // the postponed attempt left no phantom lead behind
  });

  it("stops postponing after the deferral cap and processes the row with fallbacks", async () => {
    const row = await runOneRow("Looking for a WhatsApp ordering bot for 3 bakeries", []);
    expect(row).toMatchObject({ status: "done", deferrals: 4, lead_status: "NEEDS_REVIEW" });
  });
});

describe("outbound webhook formatting", () => {
  const lead = {
    id: "lead_x", status: "AUTO_QUALIFIED", source: "email", channel: "webhook", external_id: null, created_at: new Date(),
    extracted: { contact_name: "@everyone <!channel>", email: "a@b.io", company_name: "Acme", company_domain: "b.io", intent: "SALES", urgency: "HIGH", budget: "$5k", summary: "s", confidence_score: 0.9, missing_fields: [] },
    enrichment: null, routing_reason: "r", raw_text: "t",
  } as unknown as LeadRow;

  it("sends raw JSON to generic targets", () => {
    const body = JSON.parse(formatForTarget("https://webhook.site/abc", buildLeadPayload(lead, "auto_qualified")));
    expect(body.event).toBe("lead.qualified");
    expect(body.lead.lead_id).toBe("lead_x");
    expect(body.lead.extracted.email).toBe("a@b.io");
  });

  it("formats for Discord with mentions disabled and for Slack with escaping", () => {
    const discord = JSON.parse(formatForTarget("https://discord.com/api/webhooks/1/t", buildLeadPayload(lead, "approved")));
    expect(discord.allowed_mentions).toEqual({ parse: [] });
    expect(discord.content).toMatch(/^Approved lead/);
    const slack = JSON.parse(formatForTarget("https://hooks.slack.com/services/T/B/x", buildLeadPayload(lead, "auto_qualified")));
    expect(slack.text).toContain("&lt;!channel&gt;");
    expect(targetKind("https://example.com/hook")).toBe("generic");
  });

  it("validates and masks destination URLs", () => {
    expect(validateWebhookUrl("https://webhook.site/abc-123").ok).toBe(true);
    expect(validateWebhookUrl("http://localhost:3000/hook").ok).toBe(false);
    expect(validateWebhookUrl("http://169.254.169.254/latest").ok).toBe(false);
    expect(validateWebhookUrl("javascript:alert(1)").ok).toBe(false);
    expect(maskUrl("https://discord.com/api/webhooks/123456/SECRETTOKENabcd")).toBe("https://discord.com/api/webhooks/…abcd");
  });
});

describe("CSV export", () => {
  it("neutralises spreadsheet formulas and quotes cells", () => {
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell("+1 555")).toBe(`"'+1 555"`);
    expect(csvCell(["a", "b"])).toBe('"a; b"');
    expect(csvCell(null)).toBe('""');
    const out = leadsToCsv([]);
    expect(out.startsWith("﻿lead_id,received_at,status")).toBe(true);
  });
});
