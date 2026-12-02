import { createHash } from "node:crypto";

/**
 * Canonical form used for duplicate detection. Two submissions are "the same
 * lead" when their text is identical after Unicode (NFKC) normalisation,
 * zero-width characters removed, case folded and whitespace collapsed — so a
 * lead pasted in the UI, re-sent by a webhook, or repeated in a CSV collapses
 * to one record regardless of channel or source label.
 */
export function normalizeForDedupe(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[​-‍⁠﻿]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeForDedupe(text)).digest("hex");
}
