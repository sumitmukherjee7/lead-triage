import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { clientIp, jsonError, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { getLead, getLeadDetail } from "@/lib/leads";
import { deliverLeadWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Manual "Retry webhook": re-sends a qualified/approved lead and returns the attempt results. */
export const POST = withErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = await getDb();
  const limit = await rateLimit(db, `webhook-retry:${clientIp(req)}`, 20, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter, "webhook retries");

  const lead = await getLead(db, id);
  if (!lead) return jsonError(404, "NOT_FOUND", `Lead ${id} not found.`);
  if (lead.status !== "AUTO_QUALIFIED" && lead.status !== "APPROVED") {
    return jsonError(409, "NOT_DELIVERABLE", `Only AUTO_QUALIFIED or APPROVED leads are sent to the webhook (current status: ${lead.status}).`);
  }
  const result = await deliverLeadWebhook(id, "manual_retry", 2);
  return NextResponse.json({ result, lead: await getLeadDetail(db, id) });
});
