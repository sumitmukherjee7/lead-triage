import { after, NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { clientIp, jsonError, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { getLeadDetail } from "@/lib/leads";
import { decideLead, ReviewError } from "@/lib/review";
import { deliverLeadWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** NEEDS_REVIEW → APPROVED, then POST the lead to the outbound webhook. */
export const POST = withErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = await getDb();
  const limit = await rateLimit(db, `review:${clientIp(req)}`, 60, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter);
  const note = await readNote(req);
  try {
    await decideLead(db, id, "APPROVED", note);
  } catch (err) {
    if (err instanceof ReviewError) return jsonError(err.status, err.code, err.message);
    throw err;
  }
  after(() => deliverLeadWebhook(id, "approved").catch((e) => console.error("webhook delivery failed", id, e)));
  return NextResponse.json(await getLeadDetail(db, id));
});

async function readNote(req: NextRequest): Promise<string | null> {
  try {
    const body = (await req.json()) as { note?: unknown };
    return typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  } catch {
    return null;
  }
}
