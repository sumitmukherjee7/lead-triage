import { after, NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { baseUrlFrom, clientIp, jsonError, rateLimit, readBodyText, tooManyRequests } from "@/lib/http";
import { validateIngestPayload } from "@/lib/ingest/validate";
import { ingestLead } from "@/lib/pipeline";
import { deliverLeadWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY_BYTES = 64 * 1024;
const RATE_LIMIT_PER_MINUTE = 60;

// Open by design (spec §3): no auth, no cookies. CORS lets browser-based API tools call it too.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Ingest-Channel",
  "Access-Control-Max-Age": "86400",
};

const withCors = (res: NextResponse) => {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export function GET() {
  return withCors(
    jsonError(405, "METHOD_NOT_ALLOWED", 'Use POST with a JSON body, e.g. {"source": "email", "raw_text": "Hi, I am ..."}', {}, { Allow: "POST, OPTIONS" }),
  );
}

export async function POST(req: NextRequest) {
  let db;
  try {
    db = await getDb();
  } catch (err) {
    return withCors(jsonError(503, "DATABASE_UNAVAILABLE", `Database unavailable: ${(err as Error).message}`));
  }

  const limit = await rateLimit(db, `ingest:${clientIp(req)}`, RATE_LIMIT_PER_MINUTE, 60);
  if (!limit.ok) return withCors(tooManyRequests(limit.retryAfter, "ingest requests"));

  const body = await readBodyText(req, MAX_BODY_BYTES);
  if (!body.ok) return withCors(body.response);
  if (!body.text.trim()) {
    return withCors(jsonError(400, "INVALID_JSON", 'Request body is empty. Send JSON like {"source": "email", "raw_text": "..."}.'));
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body.text);
  } catch (err) {
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      payload = Object.fromEntries(new URLSearchParams(body.text));
    } else {
      return withCors(jsonError(400, "INVALID_JSON", `Request body is not valid JSON (${(err as Error).message.slice(0, 120)}).`));
    }
  }

  const v = validateIngestPayload(payload);
  if (!v.ok) return withCors(jsonError(400, v.code, v.message, v.field ? { field: v.field } : {}));

  const channel = req.headers.get("x-ingest-channel") === "ui" ? "ui" : "webhook";
  try {
    const outcome = await ingestLead({ ...v.value, channel }, { baseUrl: baseUrlFrom(req) });
    const warnings = v.value.warnings.length ? { warnings: v.value.warnings } : {};

    if (outcome.kind === "in_progress") {
      return withCors(
        jsonError(409, "DUPLICATE_IN_PROGRESS", "An identical lead is still being processed. Retry in a few seconds to get its result.", { lead_id: outcome.leadId }, { "Retry-After": "5" }),
      );
    }
    if (outcome.kind === "duplicate") {
      return withCors(NextResponse.json({ ...outcome.response, ...warnings }, { status: 200 }));
    }
    if (outcome.webhookPending) {
      const leadId = outcome.response.lead_id;
      after(() => deliverLeadWebhook(leadId, "auto_qualified").catch((e) => console.error("webhook delivery failed", leadId, e)));
    }
    return withCors(NextResponse.json({ ...outcome.response, ...warnings }, { status: 201 }));
  } catch (err) {
    console.error("ingest failed", err);
    return withCors(jsonError(500, "PIPELINE_ERROR", `Lead could not be processed: ${(err as Error).message.slice(0, 200)}`));
  }
}
