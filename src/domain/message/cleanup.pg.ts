import { and, eq, isNull, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { get_env } from "../../helpers/index.js";
import { S3_PRESIGN_TTL_SECS } from "../../utils/cache/constants.js";
import {
  MESSAGE_CLEANUP_SAFETY_SECS,
  MESSAGE_CLEANUP_LEASE_SECS,
  MESSAGE_CLEANUP_MAX_ATTEMPTS,
  MESSAGE_CLEANUP_REFERENCE_DELAY_SECS,
  MESSAGE_CLEANUP_RETRY_BASE_SECS,
  MESSAGE_CLEANUP_RETRY_MAX_SECS,
} from "./constants.js";
import {
  messageAttachments,
  messageCleanupJobs,
  messages,
  type MessageCleanupJob,
} from "./schema.js";
export async function queueCleanupCandidates(
  db: DrizzleDb,
  bucket: string,
  objectKeys: string[],
): Promise<void> {
  if (objectKeys.length === 0) return;
  const graceSecs =
    Number(get_env("S3_PRESIGN_TTL_SECS", String(S3_PRESIGN_TTL_SECS))) +
    MESSAGE_CLEANUP_SAFETY_SECS;
  const notBefore = new Date(Date.now() + graceSecs * 1000);
  await db
    .insert(messageCleanupJobs)
    .values([...new Set(objectKeys)].map((objectKey) => ({ bucket, objectKey, notBefore })))
    .onConflictDoNothing();
}

export async function claimCleanupJobs(db: DrizzleDb, limit: number): Promise<MessageCleanupJob[]> {
  const result = await db.execute<MessageCleanupJob>(sql`
    WITH candidates AS (
      SELECT id FROM message_cleanup_jobs
      WHERE ((status IN ('PENDING', 'FAILED') AND not_before <= now())
        OR (status = 'PROCESSING' AND lease_until < now()))
        AND attempts < ${MESSAGE_CLEANUP_MAX_ATTEMPTS}
      ORDER BY not_before, id FOR UPDATE SKIP LOCKED LIMIT ${limit}
    )
    UPDATE message_cleanup_jobs job
    SET status = 'PROCESSING', attempts = attempts + 1,
        lease_until = now() + ${MESSAGE_CLEANUP_LEASE_SECS} * interval '1 second',
        updated_at = now()
    FROM candidates WHERE job.id = candidates.id
    RETURNING job.id, job.bucket, job.object_key AS "objectKey", job.status,
      job.attempts, job.not_before AS "notBefore", job.lease_until AS "leaseUntil",
      job.last_error AS "lastError", job.created_at AS "createdAt", job.updated_at AS "updatedAt"
  `);
  return result.rows;
}

export async function hasLiveObjectReference(
  db: DrizzleDb,
  bucket: string,
  objectKey: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: messageAttachments.id })
    .from(messageAttachments)
    .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
    .where(
      and(
        eq(messageAttachments.bucket, bucket),
        eq(messageAttachments.objectKey, objectKey),
        isNull(messages.deletedAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function finishCleanupJob(db: DrizzleDb, id: string): Promise<void> {
  await db
    .update(messageCleanupJobs)
    .set({ status: "COMPLETE", leaseUntil: null, lastError: null, updatedAt: sql`now()` })
    .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
}

export async function deferCleanupJob(db: DrizzleDb, id: string): Promise<void> {
  await db
    .update(messageCleanupJobs)
    .set({
      status: "PENDING",
      attempts: 0,
      leaseUntil: null,
      notBefore: sql`now() + ${MESSAGE_CLEANUP_REFERENCE_DELAY_SECS} * interval '1 second'`,
      lastError: "OBJECT_STILL_REFERENCED",
      updatedAt: sql`now()`,
    })
    .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
}

export async function failCleanupJob(db: DrizzleDb, id: string, reason: string): Promise<void> {
  await db
    .update(messageCleanupJobs)
    .set({
      status: "FAILED",
      leaseUntil: null,
      notBefore: sql`now() + LEAST(${MESSAGE_CLEANUP_RETRY_MAX_SECS}, ${MESSAGE_CLEANUP_RETRY_BASE_SECS} * power(2, LEAST(${messageCleanupJobs.attempts}, 6))) * interval '1 second'`,
      lastError: reason.slice(0, 100),
      updatedAt: sql`now()`,
    })
    .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
}

export async function cleanupJobHealth(
  db: DrizzleDb,
): Promise<{ pending: number; failed: number; exhausted: number }> {
  const result = await db.execute<{
    pending: number;
    failed: number;
    exhausted: number;
  }>(sql`
    SELECT
      count(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING'))::int AS pending,
      count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
      count(*) FILTER (WHERE status <> 'COMPLETE' AND attempts >= ${MESSAGE_CLEANUP_MAX_ATTEMPTS})::int AS exhausted
    FROM message_cleanup_jobs
  `);
  return result.rows[0] ?? { pending: 0, failed: 0, exhausted: 0 };
}

export async function findSharedAttachmentReferences(
  db: DrizzleDb,
  limit: number,
): Promise<
  Array<{
    id: string;
    bucket: string;
    objectKey: string;
    messageId: string;
    conversationId: string;
    senderId: string;
    sizeBytes: number;
  }>
> {
  const result = await db.execute<{
    id: string;
    bucket: string;
    objectKey: string;
    messageId: string;
    conversationId: string;
    senderId: string;
    sizeBytes: string;
  }>(sql`
    SELECT candidate.id, candidate.bucket, candidate."objectKey", candidate."messageId",
      candidate."conversationId", candidate."senderId", candidate."sizeBytes" FROM (
      SELECT a2.bucket, a2.object_key FROM message_attachments a2
      JOIN messages m2 ON m2.id = a2.message_id AND m2.deleted_at IS NULL
      GROUP BY a2.bucket, a2.object_key HAVING count(*) > 1
      ORDER BY a2.bucket, a2.object_key LIMIT ${limit}
    ) dup CROSS JOIN LATERAL (
      SELECT a.id, a.bucket, a.object_key AS "objectKey", a.message_id AS "messageId",
        m.conversation_id AS "conversationId", m.sender_id AS "senderId",
        a.size_bytes::text AS "sizeBytes"
      FROM message_attachments a JOIN messages m ON m.id = a.message_id
      WHERE a.bucket = dup.bucket AND a.object_key = dup.object_key AND m.deleted_at IS NULL
      ORDER BY a.id DESC LIMIT 1
    ) candidate
    ORDER BY candidate.bucket, candidate."objectKey"
  `);
  return result.rows.map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }));
}

export async function replaceSharedAttachmentKey(
  db: DrizzleDb,
  id: string,
  bucket: string,
  sourceKey: string,
  destinationKey: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ status: messageCleanupJobs.status, purpose: messageCleanupJobs.purpose })
      .from(messageCleanupJobs)
      .where(
        and(
          eq(messageCleanupJobs.bucket, bucket),
          eq(messageCleanupJobs.objectKey, destinationKey),
        ),
      )
      .for("update")
      .limit(1);
    if (!candidate || candidate.status === "PROCESSING" || candidate.purpose !== "ORPHAN")
      throw new BusinessError("CONFLICT");
    const updated = await tx.execute<{ id: string }>(sql`
      UPDATE message_attachments a SET object_key = ${destinationKey}
      WHERE a.id = ${id}::uuid AND a.bucket = ${bucket} AND a.object_key = ${sourceKey}
        AND EXISTS (SELECT 1 FROM messages m WHERE m.id = a.message_id AND m.deleted_at IS NULL)
      RETURNING a.id
    `);
    if (updated.rows.length === 0) return false;
    await tx
      .update(messageCleanupJobs)
      .set({ status: "COMPLETE", leaseUntil: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(messageCleanupJobs.bucket, bucket),
          eq(messageCleanupJobs.objectKey, destinationKey),
        ),
      );
    return true;
  });
}
