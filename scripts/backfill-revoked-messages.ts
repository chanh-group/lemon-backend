import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { get_env } from "../src/helpers/index.js";
import * as schema from "../src/configs/schema.js";
import { ConversationPgRepository } from "../src/domain/conversation/pg.js";
import { MessagePgRepository } from "../src/domain/message/pg.js";
import { BusinessError } from "../src/utils/errors/business.js";

if (
  get_env("MESSAGE_HARD_REVOKE_ENABLED", "false") === "true" ||
  get_env("MESSAGE_COPY_ON_FORWARD_ENABLED", "false") !== "true"
)
  throw new BusinessError("CONFLICT");

const pool = new Pool({ connectionString: get_env("DATABASE_URL") });
try {
  const db = drizzle(pool, { schema });
  const conversationRepo = new ConversationPgRepository(db);
  const messageRepo = new MessagePgRepository(db);
  const boundary = await conversationRepo.backfillRevocationBoundaries();
  if (boundary.unresolvedBoundaries > 0 || boundary.unresolvedReads > 0)
    throw new BusinessError("CONFLICT");
  if ((await messageRepo.findSharedAttachmentReferences(1)).length > 0)
    throw new BusinessError("CONFLICT");
  let converted = 0;
  for (;;) {
    const count = await messageRepo.backfillLegacyRevocations(100);
    if (count === 0) break;
    converted += count;
    process.stdout.write(`Converted ${converted} legacy revocations.\n`);
  }
  process.stdout.write(`Legacy revocation backfill complete: ${converted} tombstones.\n`);
} finally {
  await pool.end();
}
