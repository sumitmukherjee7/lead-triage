import { describe, expect, it } from "vitest";
import { parseLeadCsv, MAX_CSV_ROWS } from "@/lib/batch/csv";

const pdfSample = `source,raw_text
email,"Hi, I'm Aarav from Northstar Robotics (northstar.ai). Need a custom workflow
integration by next month, budget $12k. Reach me at aarav@northstar.ai"
form,"BUY CHEAP FOLLOWERS NOW CLICK HERE!!!"
dm,"looking for help with a billing bug on our account, no email attached"
`;

describe("parseLeadCsv", () => {
  it("parses the PDF sample, including the multi-line quoted field", () => {
    const r = parseLeadCsv(pdfSample);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows.map((x) => [x.row_number, x.line_number, x.source, x.status])).toEqual([
      [1, 2, "email", "queued"],
      [2, 4, "form", "queued"],
      [3, 5, "dm", "queued"],
    ]);
    expect(r.rows[0].raw_text).toContain("workflow\nintegration");
  });

  it("isolates malformed rows instead of failing the file", () => {
    const csv = [
      "﻿Source , Raw_Text,external_id,notes",
      'email,"ok row one",a1,x',
      'form,BUY CHEAP "FOLLOWERS" NOW,a2,',
      "dm,too,many,columns,here",
      ",,,",
      "email,,a5,",
      "carrier pigeon,hello there friend,a6,",
      'email,"OK ROW ONE",a7,',
      'transcript,"unterminated quote at the end',
    ].join("\n");
    const r = parseLeadCsv(csv);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const view = r.rows.map((x) => ({ n: x.row_number, line: x.line_number, status: x.status, error: x.error }));
    expect(view).toEqual([
      { n: 1, line: 2, status: "queued", error: null },
      { n: 2, line: 3, status: "queued", error: null },
      { n: 3, line: 4, status: "invalid", error: expect.stringMatching(/5 columns but the header has 4/) },
      { n: 4, line: 5, status: "invalid", error: "Empty row" },
      { n: 5, line: 6, status: "invalid", error: "raw_text is empty" },
      { n: 6, line: 7, status: "queued", error: null },
      { n: 7, line: 8, status: "duplicate", error: "Duplicate of row 1 in this file" },
      { n: 8, line: 9, status: "invalid", error: expect.stringMatching(/Malformed CSV row: Quote Not Closed/) },
    ]);
    expect(r.rows[1].raw_text).toBe('BUY CHEAP "FOLLOWERS" NOW');
    expect(r.rows[5].source).toBe("unknown");
    expect(r.rows[5].warnings[0]).toMatch(/unrecognised source/);
    expect(r.warnings).toContain("Ignored unknown column(s): notes");
  });

  it("merges unquoted commas back when raw_text is the last column", () => {
    const r = parseLeadCsv("source,raw_text\nemail,Hi, I'm Sam, need a CRM bot, sam@acme.io");
    expect(r.ok && r.rows[0]).toMatchObject({ status: "queued", raw_text: "Hi, I'm Sam, need a CRM bot, sam@acme.io" });
  });

  it("detects semicolon and tab delimiters", () => {
    const semi = parseLeadCsv("source;raw_text\nemail;hello from Europe");
    expect(semi.ok && semi.rows[0].raw_text).toBe("hello from Europe");
    const tab = parseLeadCsv("source\traw_text\ndm\thello tabs");
    expect(tab.ok && tab.rows[0].raw_text).toBe("hello tabs");
  });

  it.each([
    ["", "EMPTY_FILE"],
    ["text,channel\nhello,email", "MISSING_COLUMNS"],
    ["source,raw_text,raw_text\nemail,a,b", "DUPLICATE_COLUMNS"],
    ["source,raw_text\n", "NO_ROWS"],
    [`source,raw_text\n${Array.from({ length: MAX_CSV_ROWS + 1 }, (_, i) => `email,lead ${i}`).join("\n")}`, "TOO_MANY_ROWS"],
  ])("rejects bad files (%#) with %s", (csv, code) => {
    const r = parseLeadCsv(csv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  });

  it("rejects binary uploads", () => {
    const r = parseLeadCsv(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NOT_CSV");
  });
});
