import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { get_env } from "../src/helpers/index.js";
import * as schema from "../src/configs/schema.js";
import { createS3Storage, resolveStorageConfig } from "../src/configs/storage.js";
import { MessagePgRepository } from "../src/domain/message/pg.js";
import { BusinessError } from "../src/utils/errors/business.js";

if (get_env("MESSAGE_HARD_REVOKE_ENABLED", "false") === "true") throw new BusinessError("CONFLICT");
const config = resolveStorageConfig(process.env);
if (config.mode !== "s3") throw new BusinessError("CONFLICT");
const storage = await createS3Storage(config);
const pool = new Pool({ connectionString: get_env("DATABASE_URL") });
const repo = new MessagePgRepository(drizzle(pool, { schema }));
let copied = 0;
try {
  for (;;) {
    const refs = await repo.findSharedAttachmentReferences(50);
    if (refs.length === 0) break;
    let previousKey = "";
    for (const ref of refs) {
      const groupKey = `${ref.bucket}\0${ref.objectKey}`;
      if (groupKey !== previousKey) {
        previousKey = groupKey;
        continue;
      }
      if (ref.bucket !== storage.getBucket()) throw new BusinessError("CONFLICT");
      const destinationKey = `chat/${ref.conversationId}/${ref.senderId}/shared-backfill/${uuidv7()}`;
      await repo.queueCleanupCandidates(ref.bucket, [destinationKey]);
      await storage.copyObject({
        sourceBucket: ref.bucket,
        sourceKey: ref.objectKey,
        destinationKey,
      });
      const copiedObject = await storage.headObject(destinationKey);
      if (!copiedObject || copiedObject.contentLength !== ref.sizeBytes)
        throw new BusinessError("OBJECT_NOT_UPLOADED");
      if (await repo.replaceSharedAttachmentKey(ref.id, ref.bucket, ref.objectKey, destinationKey))
        copied++;
    }
    process.stdout.write(`Isolated ${copied} shared attachment references.\n`);
  }
  if ((await repo.findSharedAttachmentReferences(1)).length > 0)
    throw new BusinessError("CONFLICT");
  process.stdout.write(`Shared attachment backfill complete: ${copied} copies.\n`);
} finally {
  await pool.end();
}
