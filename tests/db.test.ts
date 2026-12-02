import { describe, expect, it } from "vitest";
import { createPgliteDb, setDbForTests, getDb } from "@/lib/db";

describe("database layer (PGlite)", () => {
  it("migrates idempotently and enforces the dedupe unique key", async () => {
    const db = await createPgliteDb();
    setDbForTests(db);
    await getDb();
    setDbForTests(db); // second migration run must be a no-op
    await getDb();

    const insert = `INSERT INTO leads (id, channel, source, raw_text, content_hash, status)
                    VALUES ($1, 'webhook', 'email', 'x', $2, 'PROCESSING')
                    ON CONFLICT (content_hash) DO NOTHING RETURNING id`;
    expect(await db.query(insert, ["lead_a", "hash1"])).toEqual([{ id: "lead_a" }]);
    expect(await db.query(insert, ["lead_b", "hash1"])).toEqual([]);

    const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM leads");
    expect(n).toBe(1);
  });

  it("round-trips JSONB and runs transactions atomically", async () => {
    const db = await createPgliteDb();
    setDbForTests(db);
    await getDb();
    await db.query("INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)", ["k", JSON.stringify({ a: [1, 2] })]);
    const [row] = await db.query<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'k'");
    expect(row.value).toEqual({ a: [1, 2] });

    await expect(
      db.transaction([
        { text: "INSERT INTO app_settings (key, value) VALUES ('t1', '1'::jsonb)" },
        { text: "INSERT INTO app_settings (key, value) VALUES ('k', '2'::jsonb)" }, // PK violation
      ]),
    ).rejects.toThrow();
    expect(await db.query("SELECT key FROM app_settings WHERE key = 't1'")).toEqual([]);
  });
});
