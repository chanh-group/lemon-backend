import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { vi } from "vitest";
import * as schema from "../../../src/configs/schema.js";

/** Real Drizzle SQL/mapping; only the PostgreSQL transport is replaced. No connection. */
export function testDatabase() {
  const rows: unknown[][] = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (config: unknown, _params?: unknown[]) => {
    const text = typeof config === "string" ? config : ((config as { text?: string }).text ?? "");
    return { rows: /^(begin|commit|rollback)\b/i.test(text) ? [] : (rows.shift() ?? []) };
  });
  const db = drizzle({ query } as unknown as Client, {
    schema,
    logger: { logQuery: (sql, params) => queries.push({ sql, params }) },
  });
  return { db, query, queries, rows };
}
