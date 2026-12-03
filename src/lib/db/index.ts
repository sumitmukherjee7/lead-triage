import { neon, types as pgTypes } from "@neondatabase/serverless";
import { SCHEMA_STATEMENTS } from "./schema";

export type Row = Record<string, unknown>;
export interface Statement {
  text: string;
  params?: unknown[];
}

/**
 * The tiny surface the app needs from Postgres. Production talks to Neon over
 * HTTP (no connection pool to manage in serverless functions); local dev and
 * tests use PGlite, a real Postgres compiled to WASM, so the SQL is identical.
 *
 * All queries are single statements or non-interactive transactions — that
 * keeps both drivers interchangeable and avoids holding connections open.
 */
export interface Db {
  kind: "neon" | "pglite";
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  transaction(statements: Statement[]): Promise<Row[][]>;
}

const MIGRATION_LOCK_ID = 724_001;

/** The database is not configured or cannot be reached; API routes answer 503. */
export class DatabaseUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseUnavailableError";
  }
}

/**
 * DATABASE_URL or POSTGRES_URL, else a prefixed variant (a Vercel storage
 * integration connected with a custom prefix creates e.g. NEON_DATABASE_URL).
 */
export function databaseUrlFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (env.POSTGRES_URL) return env.POSTGRES_URL;
  const key = Object.keys(env)
    .filter((k) => /_(DATABASE_URL|POSTGRES_URL)$/.test(k) && /^postgres(ql)?:\/\//.test(env[k] ?? ""))
    .sort()[0];
  return key ? env[key] : undefined;
}

let dbPromise: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!dbPromise) {
    dbPromise = init().catch((err) => {
      dbPromise = null; // allow a later request to retry (e.g. Neon waking up)
      throw err instanceof DatabaseUnavailableError ? err : new DatabaseUnavailableError((err as Error).message, { cause: err });
    });
  }
  return dbPromise;
}

/** Test hook: point the app at a specific database (e.g. in-memory PGlite). */
export function setDbForTests(db: Db | null) {
  dbPromise = db ? migrate(db).then(() => db) : null;
}

async function init(): Promise<Db> {
  const url = databaseUrlFromEnv();
  let db: Db;
  if (url) {
    db = createNeonDb(url);
  } else if (process.env.VERCEL) {
    throw new DatabaseUnavailableError(
      "DATABASE_URL is not configured. Connect a Postgres database (e.g. Neon) to this Vercel project, then redeploy.",
    );
  } else {
    db = await createPgliteDb(process.env.PGLITE_DIR || "./.data/pglite");
  }
  await migrate(db);
  return db;
}

async function migrate(db: Db) {
  await db.transaction([
    { text: `SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_ID})` },
    ...SCHEMA_STATEMENTS.map((text) => ({ text })),
  ]);
}

const INT8_OID = 20;
const parseInt8 = (value: string) => {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
};

/**
 * node-postgres type parsing returns int8 (COUNT(*), BIGSERIAL ids) as strings,
 * while PGlite returns numbers, so the same query would give different rows in
 * production and in tests. Parse safe int8 values as numbers on Neon too.
 * The driver only honours `types` per query, not as a `neon()` option.
 */
export const NEON_TYPES = {
  getTypeParser: (oid: number, format?: "text" | "binary") =>
    oid === INT8_OID ? parseInt8 : pgTypes.getTypeParser(oid, format),
};

export function createNeonDb(url: string): Db {
  const sql = neon(url);
  const opts = { types: NEON_TYPES };
  return {
    kind: "neon",
    async query<T>(text: string, params: unknown[] = []) {
      return (await sql.query(text, params, opts)) as T[];
    },
    async transaction(statements: Statement[]) {
      const results = await sql.transaction(
        statements.map((s) => sql.query(s.text, s.params ?? [], opts)),
      );
      return results as Row[][];
    },
  };
}

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir && !dataDir.startsWith("memory://")) {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dataDir, { recursive: true });
  }
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  // PGlite runs a single connection; serialise access so concurrent requests in
  // `next dev` behave like they would against a real server.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    kind: "pglite",
    query<T>(text: string, params: unknown[] = []) {
      return serial(async () => (await pg.query<T>(text, params)).rows);
    },
    transaction(statements: Statement[]) {
      return serial(() =>
        pg.transaction(async (tx) => {
          const out: Row[][] = [];
          for (const s of statements) out.push((await tx.query<Row>(s.text, s.params ?? [])).rows);
          return out;
        }),
      );
    },
  };
}

/** JSON-encode a value for a `$n::jsonb` parameter. */
export const json = (value: unknown) => JSON.stringify(value ?? null);
