import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseUnavailableError, getDb, setDbForTests } from "@/lib/db";
import { withErrors } from "@/lib/http";

describe("withErrors route wrapper", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes successful responses through untouched", async () => {
    const handler = withErrors(async (n: number) => Response.json({ n }, { status: 201 }));
    const res = await handler(7);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ n: 7 });
  });

  it("turns an unreachable database into a retryable JSON 503", async () => {
    const res = await withErrors(async () => {
      throw new DatabaseUnavailableError("DATABASE_URL is not configured.");
    })();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toEqual({
      error: { code: "DATABASE_UNAVAILABLE", message: "Database unavailable: DATABASE_URL is not configured." },
    });
  });

  it("turns any other failure into a JSON 500 without leaking the internal message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await withErrors(async () => {
      throw new Error("relation \"secret_table\" does not exist");
    })();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("secret_table");
    expect(log).toHaveBeenCalled();
  });
});

describe("getDb on Vercel without a database", () => {
  it("rejects with DatabaseUnavailableError so routes can answer 503", async () => {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (/(DATABASE_URL|POSTGRES_URL)$/.test(k)) delete process.env[k];
    process.env.VERCEL = "1";
    setDbForTests(null);
    try {
      const err = await getDb().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DatabaseUnavailableError);
      expect((err as Error).message).toMatch(/DATABASE_URL is not configured/);
    } finally {
      process.env = saved;
      setDbForTests(null);
    }
  });
});
