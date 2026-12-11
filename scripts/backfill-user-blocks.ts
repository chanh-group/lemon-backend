import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { get_env } from "../src/helpers/index.js";
import * as schema from "../src/configs/schema.js";
import { backfillUserBlocks } from "../src/domain/friend/backfill.pg.js";

const pool = new Pool({ connectionString: get_env("DATABASE_URL") });
try {
  const result = await backfillUserBlocks(drizzle(pool, { schema }));
  process.stdout.write(
    `Block backfill: ${result.inserted} inserted, ${result.converted} legacy rows converted.\n`,
  );
} finally {
  await pool.end();
}
