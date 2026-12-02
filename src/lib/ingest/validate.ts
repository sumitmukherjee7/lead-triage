import { SOURCES, type Source } from "@/lib/types";

export const MAX_RAW_TEXT_CHARS = 20_000;
export const MAX_EXTERNAL_ID_CHARS = 200;

export interface IngestInput {
  source: Source;
  raw_text: string;
  external_id: string | null;
  warnings: string[];
}

export type ValidationResult =
  | { ok: true; value: IngestInput }
  | { ok: false; code: string; message: string; field?: string };

const SOURCE_ALIASES: Record<string, Source> = {
  "e-mail": "email",
  mail: "email",
  "web form": "form",
  webform: "form",
  "contact form": "form",
  "contact-form": "form",
  "direct message": "dm",
  "direct-message": "dm",
  message: "dm",
  chat: "dm",
  whatsapp: "dm",
  linkedin: "dm",
  call: "transcript",
  "call transcript": "transcript",
  meeting: "transcript",
};

const typeName = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/**
 * Removes characters Postgres cannot store (NUL) and other C0 control chars
 * except tab/newline, and repairs lone UTF-16 surrogates.
 */
export function sanitizeText(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.toWellFormed().replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/**
 * Normalises a free-text source label. Unknown or missing labels are not an
 * error (only raw_text is mandatory): they become "unknown" with a warning.
 */
export function normalizeSource(value: unknown): { source: Source; warning?: string } {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return { source: "unknown", warning: "source not provided; stored as 'unknown'" };
  }
  if (typeof value !== "string") {
    return { source: "unknown", warning: `source must be a string (got ${typeName(value)}); stored as 'unknown'` };
  }
  const v = value.trim().toLowerCase();
  if ((SOURCES as readonly string[]).includes(v)) return { source: v as Source };
  if (SOURCE_ALIASES[v]) return { source: SOURCE_ALIASES[v] };
  return {
    source: "unknown",
    warning: `unrecognised source '${value.slice(0, 40)}' (expected one of ${SOURCES.join(", ")}); stored as 'unknown'`,
  };
}

/** Validates a POST /api/ingest body (already JSON-parsed). */
export function validateIngestPayload(body: unknown): ValidationResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      code: "INVALID_BODY",
      message: `Request body must be a JSON object like {"source": "email", "raw_text": "..."} (got ${typeName(body)}).`,
    };
  }
  const b = body as Record<string, unknown>;
  const warnings: string[] = [];

  if (!("raw_text" in b) || b.raw_text === undefined) {
    return { ok: false, code: "MISSING_RAW_TEXT", field: "raw_text", message: "raw_text is required." };
  }
  if (typeof b.raw_text !== "string") {
    return {
      ok: false,
      code: "INVALID_RAW_TEXT",
      field: "raw_text",
      message: `raw_text must be a string (got ${typeName(b.raw_text)}).`,
    };
  }
  const raw_text = sanitizeText(b.raw_text).trim();
  if (raw_text.length === 0) {
    return { ok: false, code: "EMPTY_RAW_TEXT", field: "raw_text", message: "raw_text must not be empty or whitespace." };
  }
  if (raw_text.length > MAX_RAW_TEXT_CHARS) {
    return {
      ok: false,
      code: "RAW_TEXT_TOO_LONG",
      field: "raw_text",
      message: `raw_text is ${raw_text.length} characters; the maximum is ${MAX_RAW_TEXT_CHARS}.`,
    };
  }

  const { source, warning } = normalizeSource(b.source);
  if (warning) warnings.push(warning);

  let external_id: string | null = null;
  if (b.external_id !== undefined && b.external_id !== null && b.external_id !== "") {
    if (typeof b.external_id === "string" || typeof b.external_id === "number") {
      external_id = sanitizeText(String(b.external_id)).trim().slice(0, MAX_EXTERNAL_ID_CHARS) || null;
    } else {
      warnings.push(`external_id must be a string or number (got ${typeName(b.external_id)}); ignored`);
    }
  }

  return { ok: true, value: { source, raw_text, external_id, warnings } };
}
