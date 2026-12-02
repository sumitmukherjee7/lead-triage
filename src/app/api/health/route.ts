import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { describeChain } from "@/lib/llm/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Liveness + configuration summary (never exposes secrets). */
export async function GET() {
  let database = "ok";
  let dbKind: string | null = null;
  try {
    const db = await getDb();
    dbKind = db.kind;
    await db.query("SELECT 1");
  } catch (err) {
    database = `error: ${(err as Error).message.slice(0, 160)}`;
  }
  const llm = describeChain();
  return NextResponse.json(
    {
      ok: database === "ok" && llm.length > 0,
      database,
      database_driver: dbKind,
      llm_chain: llm,
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    },
    { status: database === "ok" ? 200 : 503 },
  );
}
