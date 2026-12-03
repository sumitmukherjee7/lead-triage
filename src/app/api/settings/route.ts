import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { clientIp, jsonError, rateLimit, readBodyText, tooManyRequests, withErrors } from "@/lib/http";
import { describeChain } from "@/lib/llm/providers";
import { getWebhookUrl, maskUrl, setWebhookUrl, targetKind, validateWebhookUrl } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function view() {
  const db = await getDb();
  const url = await getWebhookUrl(db);
  const recent = await db.query(
    `SELECT at, trigger, target, success, status_code, error FROM webhook_deliveries ORDER BY id DESC LIMIT 5`,
  );
  return {
    webhook: { configured: !!url, masked_url: maskUrl(url), kind: url ? targetKind(url) : null },
    llm_chain: describeChain(),
    recent_deliveries: recent,
  };
}

export const GET = withErrors(async () => {
  return NextResponse.json(await view());
});

/** Set or clear the outbound webhook URL. The URL is validated with the same SSRF policy as enrichment. */
export const PUT = withErrors(async (req: NextRequest) => {
  const db = await getDb();
  const limit = await rateLimit(db, `settings:${clientIp(req)}`, 20, 60);
  if (!limit.ok) return tooManyRequests(limit.retryAfter);
  const body = await readBodyText(req, 8 * 1024);
  if (!body.ok) return body.response;
  let payload: { webhook_url?: unknown };
  try {
    payload = JSON.parse(body.text || "{}");
  } catch {
    return jsonError(400, "INVALID_JSON", "Body must be JSON like {\"webhook_url\": \"https://...\"}.");
  }
  if (payload.webhook_url === null || payload.webhook_url === "") {
    await setWebhookUrl(db, null);
    return NextResponse.json(await view());
  }
  const v = validateWebhookUrl(payload.webhook_url);
  if (!v.ok) return jsonError(400, "INVALID_WEBHOOK_URL", v.message, { field: "webhook_url" });
  await setWebhookUrl(db, v.url);
  return NextResponse.json(await view());
});
