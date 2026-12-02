import { parse } from "csv-parse/sync";
import { normalizeSource, sanitizeText, MAX_EXTERNAL_ID_CHARS, MAX_RAW_TEXT_CHARS } from "@/lib/ingest/validate";
import { normalizeForDedupe } from "@/lib/ingest/dedupe";
import type { Source } from "@/lib/types";

export const MAX_CSV_BYTES = 1_000_000;
export const MAX_CSV_ROWS = 200;

export interface ParsedCsvRow {
  row_number: number;
  line_number: number;
  source: Source | null;
  raw_text: string | null;
  external_id: string | null;
  status: "queued" | "invalid" | "duplicate";
  error: string | null;
  warnings: string[];
}

export type ParsedCsv =
  | { ok: true; rows: ParsedCsvRow[]; warnings: string[]; header: string[]; delimiter: string }
  | { ok: false; code: string; message: string };

const REQUIRED = ["source", "raw_text"] as const;
const KNOWN = new Set(["source", "raw_text", "external_id"]);

const normalizeHeader = (h: string) => h.replace(/^﻿/, "").trim().replace(/^["']|["']$/g, "").trim().toLowerCase().replace(/[\s-]+/g, "_");

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const counts = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ",";
}

const countNewlines = (s: string) => (s.match(/\n/g) ?? []).length;

interface Collected {
  line: number;
  fields?: string[];
  parseError?: string;
}

/**
 * Parses an uploaded CSV without ever failing the whole file because of one
 * bad row. File-level problems (not text, missing required columns, too many
 * rows) are rejected up front with a clear message; row-level problems
 * (unbalanced quotes, wrong column count, empty text, in-file duplicates)
 * become per-row statuses shown in the batch table.
 */
export function parseLeadCsv(input: string | Uint8Array): ParsedCsv {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    if (input.byteLength > MAX_CSV_BYTES) return { ok: false, code: "FILE_TOO_LARGE", message: `CSV is ${input.byteLength} bytes; the limit is ${MAX_CSV_BYTES}.` };
    if (input.subarray(0, 8192).includes(0)) return { ok: false, code: "NOT_CSV", message: "File looks binary (contains NUL bytes). Upload a UTF-8 .csv file." };
    text = new TextDecoder("utf-8").decode(input);
  }
  text = text.replace(/^﻿/, "");
  if (Buffer.byteLength(text) > MAX_CSV_BYTES) return { ok: false, code: "FILE_TOO_LARGE", message: `CSV exceeds ${MAX_CSV_BYTES} bytes.` };
  if (!text.trim()) return { ok: false, code: "EMPTY_FILE", message: "The CSV file is empty." };

  const delimiter = detectDelimiter(text);
  const collected: Collected[] = [];
  let records: { record: string[]; info: { lines: number }; raw: string }[];
  try {
    records = parse(text, {
      delimiter,
      bom: true,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
      skip_records_with_error: true,
      info: true,
      raw: true,
      on_skip: (err: { message?: string; lines?: number } | undefined, raw?: string) => {
        const end = err?.lines ?? 0;
        const line = Math.max(1, end - countNewlines((raw ?? "").replace(/\r?\n$/, "").trimEnd()));
        if (!collected.some((c) => c.parseError && c.line === line)) {
          collected.push({ line, parseError: (err?.message ?? "unparseable row").replace(/\s+/g, " ").slice(0, 160) });
        }
      },
    }) as unknown as { record: string[]; info: { lines: number }; raw: string }[];
  } catch (err) {
    return { ok: false, code: "UNPARSEABLE_CSV", message: `Could not parse the CSV: ${(err as Error).message.slice(0, 200)}` };
  }
  if (records.length === 0) return { ok: false, code: "NO_HEADER", message: "Could not find a header row." };

  const header = records[0].record.map(normalizeHeader);
  const missing = REQUIRED.filter((r) => !header.includes(r));
  if (missing.length) {
    return {
      ok: false,
      code: "MISSING_COLUMNS",
      message: `Missing required column(s): ${missing.join(", ")}. Found: ${header.filter(Boolean).join(", ") || "(none)"}. Expected header: source,raw_text[,external_id]`,
    };
  }
  const dupHeaders = header.filter((h, i) => h && header.indexOf(h) !== i);
  if (dupHeaders.length) return { ok: false, code: "DUPLICATE_COLUMNS", message: `Column(s) appear more than once: ${[...new Set(dupHeaders)].join(", ")}` };

  const warnings: string[] = [];
  const unknown = header.filter((h) => h && !KNOWN.has(h));
  if (unknown.length) warnings.push(`Ignored unknown column(s): ${unknown.join(", ")}`);
  if (delimiter !== ",") warnings.push(`Detected '${delimiter === "\t" ? "tab" : delimiter}' as the delimiter`);

  for (const r of records.slice(1)) {
    const line = r.info.lines - countNewlines(r.raw.replace(/\r?\n$/, ""));
    collected.push({ line, fields: r.record });
  }
  collected.sort((a, b) => a.line - b.line);

  const dataRows = collected.length;
  if (dataRows === 0) return { ok: false, code: "NO_ROWS", message: "The CSV has a header but no data rows." };
  if (dataRows > MAX_CSV_ROWS) {
    return { ok: false, code: "TOO_MANY_ROWS", message: `The CSV has ${dataRows} data rows; the limit is ${MAX_CSV_ROWS} per upload. Split the file.` };
  }

  const idx = { source: header.indexOf("source"), raw: header.indexOf("raw_text"), ext: header.indexOf("external_id") };
  const seen = new Map<string, number>();
  const rows: ParsedCsvRow[] = collected.map((c, i) => {
    const row: ParsedCsvRow = {
      row_number: i + 1,
      line_number: c.line,
      source: null,
      raw_text: null,
      external_id: null,
      status: "invalid",
      error: null,
      warnings: [],
    };
    if (c.parseError) {
      row.error = `Malformed CSV row: ${c.parseError}`;
      return row;
    }
    let fields = c.fields!;
    if (fields.every((f) => !f.trim())) {
      row.error = "Empty row";
      return row;
    }
    if (fields.length > header.length) {
      if (idx.raw === header.length - 1) {
        fields = [...fields.slice(0, idx.raw), fields.slice(idx.raw).join(delimiter)];
        row.warnings.push("raw_text contained unquoted delimiters; extra columns were merged back into it");
      } else {
        row.error = `Row has ${fields.length} columns but the header has ${header.length} (unquoted commas in raw_text?)`;
        return row;
      }
    }

    const ext = idx.ext >= 0 ? sanitizeText(fields[idx.ext] ?? "").trim() : "";
    row.external_id = ext ? ext.slice(0, MAX_EXTERNAL_ID_CHARS) : null;
    const { source, warning } = normalizeSource(fields[idx.source]);
    row.source = source;
    if (warning) row.warnings.push(warning);

    const raw = sanitizeText(fields[idx.raw] ?? "").trim();
    if (!raw) {
      row.error = "raw_text is empty";
      return row;
    }
    if (raw.length > MAX_RAW_TEXT_CHARS) {
      row.error = `raw_text is ${raw.length} characters (max ${MAX_RAW_TEXT_CHARS})`;
      return row;
    }
    row.raw_text = raw;

    const key = normalizeForDedupe(raw);
    const first = seen.get(key);
    if (first !== undefined) {
      row.status = "duplicate";
      row.error = `Duplicate of row ${first} in this file`;
      return row;
    }
    seen.set(key, row.row_number);
    row.status = "queued";
    return row;
  });

  return { ok: true, rows, warnings, header, delimiter };
}
