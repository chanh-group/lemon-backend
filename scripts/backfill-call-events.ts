import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { get_env } from "../src/helpers/index.js";
import * as schema from "../src/configs/schema.js";
import { backfillCallEvents } from "../src/domain/call/backfill.js";

const dryRun = process.argv.includes("--dry-run");
const pool = new Pool({ connectionString: get_env("DATABASE_URL") });
try {
  const result = await backfillCallEvents(drizzle(pool, { schema }), {
    dryRun,
    onProgress: (examined, inserted) =>
      process.stdout.write(`Examined ${examined} legacy calls; inserted ${inserted} markers.\n`),
  });
  process.stdout.write(
    dryRun
      ? `Dry run: ${result.examined} calls need markers.\n`
      : `Backfill complete: ${result.inserted} markers inserted.\n`,
  );
} finally {
  await pool.end();
}
