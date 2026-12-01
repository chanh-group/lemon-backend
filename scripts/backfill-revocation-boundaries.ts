import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { get_env } from "../src/helpers/index.js";
import * as schema from "../src/configs/schema.js";
import { ConversationPgRepository } from "../src/domain/conversation/pg.js";
import { BusinessError } from "../src/utils/errors/business.js";

const pool = new Pool({ connectionString: get_env("DATABASE_URL") });
try {
  const result = await new ConversationPgRepository(
    drizzle(pool, { schema }),
  ).backfillRevocationBoundaries();
  process.stdout.write(JSON.stringify(result) + "\n");
  if (result.unresolvedBoundaries > 0 || result.unresolvedReads > 0)
    throw new BusinessError("CONFLICT");
} finally {
  await pool.end();
}
