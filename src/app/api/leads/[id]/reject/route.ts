import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { clientIp, jsonError, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { getLeadDetail } from "@/lib/leads";
import { decideLead, ReviewError } from "@/lib/review";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** NEEDS_REVIEW → REJECTED (no webhook). */
export const POST = withErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = await getDb();
  const limit = await rateLimit(db, `review:${clientIp(req)}`, 60, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter);
  let note: string | null = null;
  try {
    const body = (await req.json()) as { note?: unknown };
    note = typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  } catch {
    /* body is optional */
  }
  try {
    await decideLead(db, id, "REJECTED", note);
  } catch (err) {
    if (err instanceof ReviewError) return jsonError(err.status, err.code, err.message);
    throw err;
  }
  return NextResponse.json(await getLeadDetail(db, id));
});
