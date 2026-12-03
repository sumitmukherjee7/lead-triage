import "server-only";
import { NextResponse } from "next/server";
import { DatabaseUnavailableError, type Db } from "@/lib/db";

export function jsonError(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers?: HeadersInit) {
  return NextResponse.json({ error: { code, message, ...extra } }, { status, headers });
}

/**
 * Wraps a route handler so a failure is always a JSON error, never an empty
 * 500: an unreachable database is a retryable 503, anything else a 500 that
 * does not leak internals (the details go to the function log).
 */
export function withErrors<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof DatabaseUnavailableError) {
        return jsonError(503, "DATABASE_UNAVAILABLE", `Database unavailable: ${err.message}`, {}, { "Retry-After": "5" });
      }
      console.error("route handler failed", err);
      return jsonError(500, "INTERNAL_ERROR", "Unexpected server error. Details were logged.");
    }
  };
}

/** Client IP as seen by Vercel's proxy (which overwrites these headers, so they are not spoofable there). */
export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim();
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return "unknown";
}

/** Public origin for links in API responses. */
export function baseUrlFrom(req: Request): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  const proto = req.headers.get("x-forwarded-proto") ?? (host?.startsWith("localhost") ? "http" : "https");
  return host ? `${proto}://${host}` : new URL(req.url).origin;
}

/**
 * Fixed-window rate limit stored in Postgres (shared by all serverless
 * instances). Fails open if the database is unavailable — the request would
 * fail anyway, and we never want the limiter to be the outage.
 */
export async function rateLimit(db: Db, key: string, limit: number, windowSec: number): Promise<{ ok: boolean; retryAfter: number }> {
  const windowIndex = Math.floor(Date.now() / 1000 / windowSec);
  const bucket = `${key}:${windowIndex}`;
  try {
    const rows = await db.query<{ count: number }>(
      `INSERT INTO rate_limits (bucket, count, expires_at) VALUES ($1, 1, now() + make_interval(secs => $2))
       ON CONFLICT (bucket) DO UPDATE SET count = rate_limits.count + 1
       RETURNING count`,
      [bucket, windowSec * 2],
    );
    if (Math.random() < 0.02) void db.query(`DELETE FROM rate_limits WHERE expires_at < now()`).catch(() => {});
    const count = rows[0]?.count ?? 0;
    const retryAfter = (windowIndex + 1) * windowSec - Math.floor(Date.now() / 1000);
    return { ok: count <= limit, retryAfter: Math.max(1, retryAfter) };
  } catch {
    return { ok: true, retryAfter: 0 };
  }
}

export function tooManyRequests(retryAfter: number, what = "requests") {
  return jsonError(429, "RATE_LIMITED", `Too many ${what} from this IP. Try again in ${retryAfter}s.`, { retry_after_seconds: retryAfter }, {
    "Retry-After": String(retryAfter),
  });
}

/** Reads a request body as text with a hard size cap (checked before and after reading). */
export async function readBodyText(req: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; response: NextResponse }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    return { ok: false, response: jsonError(413, "PAYLOAD_TOO_LARGE", `Request body is ${declared} bytes; the limit is ${maxBytes} bytes.`) };
  }
  const text = await req.text();
  if (Buffer.byteLength(text) > maxBytes) {
    return { ok: false, response: jsonError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds the ${maxBytes}-byte limit.`) };
  }
  return { ok: true, text };
}
