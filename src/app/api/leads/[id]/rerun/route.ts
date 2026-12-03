import { after, NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { baseUrlFrom, clientIp, jsonError, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { getLead, getLeadDetail } from "@/lib/leads";
import { rerunLead } from "@/lib/pipeline";
import { deliverLeadWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const STUCK_AFTER_MS = 150_000;

/**
 * Re-runs extraction → enrichment → routing, e.g. after an LLM outage left a
 * lead with fallback fields. Allowed for NEEDS_REVIEW leads and for leads stuck
 * in PROCESSING.
 */
export const POST = withErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = await getDb();
  const limit = await rateLimit(db, `rerun:${clientIp(req)}`, 10, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter, "re-runs");

  const lead = await getLead(db, id);
  if (!lead) return jsonError(404, "NOT_FOUND", `Lead ${id} not found.`);
  const stuck = lead.status === "PROCESSING" && Date.now() - new Date(lead.updated_at).getTime() > STUCK_AFTER_MS;
  if (lead.status !== "NEEDS_REVIEW" && !stuck) {
    return jsonError(409, "NOT_RERUNNABLE", `Only NEEDS_REVIEW (or stuck PROCESSING) leads can be re-run (current status: ${lead.status}).`);
  }
  const response = await rerunLead(id, { baseUrl: baseUrlFrom(req) });
  if (response?.status === "AUTO_QUALIFIED") {
    after(() => deliverLeadWebhook(id, "auto_qualified").catch((e) => console.error("webhook delivery failed", id, e)));
  }
  return NextResponse.json({ result: response, lead: await getLeadDetail(db, id) });
});
