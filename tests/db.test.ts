import { neonConfig } from "@neondatabase/serverless";
import { describe, expect, it } from "vitest";
import { createNeonDb, createPgliteDb, databaseUrlFromEnv, setDbForTests, getDb } from "@/lib/db";

describe("databaseUrlFromEnv", () => {
  const pg = "postgresql://u:p@ep-x.us-east-1.aws.neon.tech/neondb?sslmode=require";
  it("prefers DATABASE_URL, then POSTGRES_URL", () => {
    expect(databaseUrlFromEnv({ DATABASE_URL: "postgres://a", POSTGRES_URL: "postgres://b" })).toBe("postgres://a");
    expect(databaseUrlFromEnv({ POSTGRES_URL: "postgres://b" })).toBe("postgres://b");
  });
  it("accepts a prefixed variant from a storage integration, but not unpooled or non-Postgres values", () => {
    expect(databaseUrlFromEnv({ NEON_DATABASE_URL: pg })).toBe(pg);
    expect(databaseUrlFromEnv({ STORAGE_POSTGRES_URL: pg })).toBe(pg);
    expect(databaseUrlFromEnv({ NEON_DATABASE_URL_UNPOOLED: pg })).toBeUndefined();
    expect(databaseUrlFromEnv({ REDIS_DATABASE_URL: "redis://cache:6379" })).toBeUndefined();
    expect(databaseUrlFromEnv({})).toBeUndefined();
  });
});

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

describe("database layer (Neon HTTP driver)", () => {
  it("returns the same JS types as PGlite (int8 as numbers, timestamptz as Date, jsonb parsed)", async () => {
    // A canned Neon HTTP response; the real driver parses it with our type config.
    const fields = [
      { name: "n", dataTypeID: 20 }, // int8, e.g. COUNT(*) or a BIGSERIAL id
      { name: "huge", dataTypeID: 20 }, // beyond 2^53: kept as a string, never rounded
      { name: "at", dataTypeID: 1184 }, // timestamptz
      { name: "value", dataTypeID: 3802 }, // jsonb
      { name: "epoch", dataTypeID: 1700 }, // numeric stays a string in both drivers
    ];
    const result = { command: "SELECT", rowCount: 1, rowAsArray: true, fields, rows: [["7", "9007199254740993", "2026-12-02 10:00:00+00", '{"a":[1,2]}', "1.5"]] };
    const requests: unknown[] = [];
    const previous = neonConfig.fetchFunction;
    neonConfig.fetchFunction = async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const payload = Array.isArray(body.queries) ? { results: body.queries.map(() => result) } : result;
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const db = createNeonDb("postgresql://user:pw@ep-test-123456.us-east-2.aws.neon.tech/neondb?sslmode=require");
      const expected = { n: 7, huge: "9007199254740993", at: new Date("2026-12-02T10:00:00Z"), value: { a: [1, 2] }, epoch: "1.5" };
      expect(await db.query("SELECT $1::int8 AS n", [7])).toEqual([expected]);
      expect(await db.transaction([{ text: "SELECT 1" }, { text: "SELECT 2" }])).toEqual([[expected], [expected]]);
      expect(requests).toHaveLength(2);
    } finally {
      neonConfig.fetchFunction = previous;
    }

    // And PGlite, for the same expressions:
    const pg = await createPgliteDb();
    const [row] = await pg.query("SELECT count(*) AS n, '{\"a\":[1,2]}'::jsonb AS value, 1.5::numeric AS epoch FROM (VALUES (1),(2),(3),(4),(5),(6),(7)) v(x)");
    expect(row).toEqual({ n: 7, value: { a: [1, 2] }, epoch: "1.5" });
  });
});
