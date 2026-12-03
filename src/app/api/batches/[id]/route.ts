import { after, NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { baseUrlFrom, jsonError, withErrors } from "@/lib/http";
import { getBatch, needsResume, runBatch } from "@/lib/batch/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Batch progress. Doubles as a heartbeat: if rows are still pending but no
 * worker holds the lease (the previous function hit its time limit or was
 * recycled), this request starts a new worker in the background.
 */
export const GET = withErrors(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = await getDb();
  const data = await getBatch(db, id);
  if (!data) return jsonError(404, "NOT_FOUND", `Batch ${id} not found.`);

  let resumed = false;
  if (data.batch.status !== "completed" && (await needsResume(db, id))) {
    resumed = true;
    const baseUrl = baseUrlFrom(req);
    after(() => runBatch(id, { baseUrl }).catch((e) => console.error("batch resume crashed", id, e)));
  }
  return NextResponse.json({ ...data, resumed });
});
