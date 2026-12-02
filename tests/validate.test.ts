import { describe, expect, it } from "vitest";
import { normalizeSource, sanitizeText, validateIngestPayload } from "@/lib/ingest/validate";
import { contentHash, normalizeForDedupe } from "@/lib/ingest/dedupe";

describe("validateIngestPayload", () => {
  it("accepts the spec example", () => {
    const r = validateIngestPayload({ source: "email", raw_text: "Hey team, I'm Rohan" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toMatchObject({ source: "email", raw_text: "Hey team, I'm Rohan", warnings: [] });
  });

  it.each([
    [undefined, "INVALID_BODY"],
    [null, "INVALID_BODY"],
    [[1, 2], "INVALID_BODY"],
    ["just a string", "INVALID_BODY"],
    [{ source: "email" }, "MISSING_RAW_TEXT"],
    [{ raw_text: 42 }, "INVALID_RAW_TEXT"],
    [{ raw_text: null }, "INVALID_RAW_TEXT"],
    [{ raw_text: ["a"] }, "INVALID_RAW_TEXT"],
    [{ raw_text: { text: "a" } }, "INVALID_RAW_TEXT"],
    [{ raw_text: "" }, "EMPTY_RAW_TEXT"],
    [{ raw_text: "   \n\t " }, "EMPTY_RAW_TEXT"],
    [{ raw_text: "\u0000\u0000" }, "EMPTY_RAW_TEXT"],
    [{ raw_text: "a".repeat(20_001) }, "RAW_TEXT_TOO_LONG"],
  ])("rejects %j with %s", (body, code) => {
    const r = validateIngestPayload(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  });

  it("defaults a missing or unknown source to 'unknown' with a warning", () => {
    const missing = validateIngestPayload({ raw_text: "hello there" });
    const odd = validateIngestPayload({ raw_text: "hello there", source: "carrier pigeon" });
    expect(missing.ok && missing.value.source).toBe("unknown");
    expect(odd.ok && odd.value.source).toBe("unknown");
    expect(odd.ok && odd.value.warnings[0]).toMatch(/unrecognised source/);
  });

  it("normalises source case and aliases", () => {
    expect(normalizeSource(" EMAIL ").source).toBe("email");
    expect(normalizeSource("WhatsApp").source).toBe("dm");
    expect(normalizeSource(7).source).toBe("unknown");
  });

  it("strips NUL/control characters Postgres cannot store", () => {
    expect(sanitizeText("a\u0000b\u0007c\r\nd")).toBe("abc\nd");
    expect(sanitizeText("lone \uD800 surrogate")).toBe("lone � surrogate");
  });
});

describe("dedupe hashing", () => {
  it("treats case, whitespace and zero-width chars as the same lead", () => {
    const a = "Hi, I'm Aarav from Northstar Robotics.\nBudget $12k";
    const b = "  hi, i'm  aarav from northstar robotics. budget​ $12K  ";
    expect(normalizeForDedupe(a)).toBe(normalizeForDedupe(b));
    expect(contentHash(a)).toBe(contentHash(b));
  });
  it("distinguishes different text", () => {
    expect(contentHash("budget $12k")).not.toBe(contentHash("budget $13k"));
  });
});
