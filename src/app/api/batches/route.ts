import { after, NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { baseUrlFrom, clientIp, jsonError, rateLimit, tooManyRequests, withErrors } from "@/lib/http";
import { MAX_CSV_BYTES, parseLeadCsv } from "@/lib/batch/csv";
import { createBatch, getBatch, listBatches, runBatch } from "@/lib/batch/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = withErrors(async () => {
  const db = await getDb();
  return NextResponse.json({ batches: await listBatches(db, 10) });
});

/**
 * Upload a CSV (multipart field "file", or a raw text/csv body). Headers and
 * rows are validated synchronously; processing starts in the background and
 * the client polls GET /api/batches/:id for per-row progress.
 */
export const POST = withErrors(async (req: NextRequest) => {
  const db = await getDb();
  const limit = await rateLimit(db, `batch:${clientIp(req)}`, 10, 600);
  if (!limit.ok) return tooManyRequests(limit.retryAfter, "CSV uploads");

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_CSV_BYTES + 64 * 1024) {
    return jsonError(413, "FILE_TOO_LARGE", `Upload is ${declared} bytes; the CSV limit is ${MAX_CSV_BYTES} bytes.`);
  }

  let bytes: Uint8Array;
  let filename: string | null = null;
  const contentType = req.headers.get("content-type") ?? "";
  try {
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!file || typeof file === "string") return jsonError(400, "MISSING_FILE", 'Attach the CSV as multipart field "file".');
      if (file.size > MAX_CSV_BYTES) return jsonError(413, "FILE_TOO_LARGE", `CSV is ${file.size} bytes; the limit is ${MAX_CSV_BYTES}.`);
      filename = file.name || null;
      if (filename && !/\.(csv|txt|tsv)$/i.test(filename)) {
        return jsonError(400, "NOT_CSV", `Expected a .csv file, got "${filename.slice(0, 80)}".`);
      }
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      bytes = new Uint8Array(await req.arrayBuffer());
      filename = req.headers.get("x-filename");
    }
  } catch (err) {
    return jsonError(400, "INVALID_UPLOAD", `Could not read the upload: ${(err as Error).message.slice(0, 160)}`);
  }

  const parsed = parseLeadCsv(bytes);
  if (!parsed.ok) return jsonError(400, parsed.code, parsed.message);

  const batchId = await createBatch(db, filename, parsed.rows, parsed.warnings);
  const baseUrl = baseUrlFrom(req);
  if (parsed.rows.some((r) => r.status === "queued")) {
    after(() => runBatch(batchId, { baseUrl }).catch((e) => console.error("batch worker crashed", batchId, e)));
  }
  return NextResponse.json(await getBatch(db, batchId), { status: 202 });
});
