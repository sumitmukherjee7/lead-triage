import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { clientIp, jsonError, rateLimit, readBodyText, tooManyRequests, withErrors } from "@/lib/http";
import { getLeadDetail } from "@/lib/leads";
import { editLead, ReviewEditSchema, ReviewError } from "@/lib/review";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Ctx = { params: Promise<{ id: string }> };

export const GET = withErrors(async (_req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const db = await getDb();
  const lead = await getLeadDetail(db, id);
  if (!lead) return jsonError(404, "NOT_FOUND", `Lead ${id} not found.`);
  return NextResponse.json(lead);
});

/** Reviewer edits to extracted fields (NEEDS_REVIEW only). */
export const PATCH = withErrors(async (req: NextRequest, { params }: Ctx) => {
  const { id } = await params;
  const db = await getDb();
  const limit = await rateLimit(db, `review:${clientIp(req)}`, 60, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter);

  const body = await readBodyText(req, 16 * 1024);
  if (!body.ok) return body.response;
  let payload: unknown;
  try {
    payload = JSON.parse(body.text || "{}");
  } catch {
    return jsonError(400, "INVALID_JSON", "Body must be JSON.");
  }
  const parsed = ReviewEditSchema.safeParse(payload);
  if (!parsed.success) return jsonError(400, "INVALID_FIELDS", z.prettifyError(parsed.error));

  try {
    const result = await editLead(db, id, parsed.data);
    return NextResponse.json({ ...result, lead: await getLeadDetail(db, id) });
  } catch (err) {
    if (err instanceof ReviewError) return jsonError(err.status, err.code, err.message);
    throw err;
  }
});
