import type { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { leadsToCsv } from "@/lib/csvExport";
import { leadFilter, type LeadRow } from "@/lib/leads";
import { withErrors } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_EXPORT_ROWS = 5000;

/** CSV of the dashboard's active view (same status filter + search as the list). */
export const GET = withErrors(async (req: NextRequest) => {
  const status = req.nextUrl.searchParams.get("status");
  const q = req.nextUrl.searchParams.get("q");
  const db = await getDb();
  const { where, params } = leadFilter(status, q);
  const rows = await db.query<LeadRow>(`SELECT * FROM leads ${where} ORDER BY created_at DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`, params);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const label = (status ?? "all").toLowerCase().replace(/[^a-z_]/g, "");
  return new Response(leadsToCsv(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="leads-${label || "all"}-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
});
