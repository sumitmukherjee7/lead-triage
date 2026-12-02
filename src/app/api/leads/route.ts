import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { countByStatus, listLeads } from "@/lib/leads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const db = await getDb();
  const [leads, counts] = await Promise.all([
    listLeads(db, {
      status: sp.get("status"),
      q: sp.get("q"),
      limit: Number(sp.get("limit") ?? 100) || 100,
      offset: Number(sp.get("offset") ?? 0) || 0,
    }),
    countByStatus(db),
  ]);
  return NextResponse.json({ leads, counts });
}
