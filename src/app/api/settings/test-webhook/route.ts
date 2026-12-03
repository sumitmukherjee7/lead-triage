import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { clientIp, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { sendTestWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export const POST = withErrors(async (req: NextRequest) => {
  const db = await getDb();
  const limit = await rateLimit(db, `webhook-test:${clientIp(req)}`, 10, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter, "test deliveries");
  return NextResponse.json(await sendTestWebhook());
});
