import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { AVATAR_CLEANUP_ERROR_MAX_LENGTH, AVATAR_CLEANUP_MAX_ATTEMPTS } from "./constants.js";
import { avatarCleanupJobs, conversations } from "./schema.js";

export async function findPendingAvatarCleanupJobs(
  db: DrizzleDb,
  limit: number,
): Promise<
  Array<{ id: string; conversationId: string | null; objectKey: string; attempts: number }>
> {
  return db
    .select({
      id: avatarCleanupJobs.id,
      conversationId: avatarCleanupJobs.conversationId,
      objectKey: avatarCleanupJobs.objectKey,
      attempts: avatarCleanupJobs.attempts,
    })
    .from(avatarCleanupJobs)
    .where(
      and(
        eq(avatarCleanupJobs.status, "PENDING"),
        lt(avatarCleanupJobs.attempts, AVATAR_CLEANUP_MAX_ATTEMPTS),
      ),
    )
    .limit(limit);
}

export async function getGroupAvatarUrls(
  db: DrizzleDb,
  conversationIds: string[],
): Promise<Map<string, string | null>> {
  if (conversationIds.length === 0) return new Map();
  const rows = await db
    .select({ id: conversations.id, avatarUrl: conversations.avatarUrl })
    .from(conversations)
    .where(
      and(
        inArray(conversations.id, conversationIds),
        eq(conversations.kind, "GROUP"),
        isNull(conversations.deletedAt),
      ),
    );
  return new Map(rows.map((row) => [row.id, row.avatarUrl]));
}

export async function completeAvatarCleanupJobs(db: DrizzleDb, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const res = await db.delete(avatarCleanupJobs).where(inArray(avatarCleanupJobs.id, ids));
  return (res as unknown as { rowCount?: number }).rowCount ?? ids.length;
}

export async function failAvatarCleanupJobs(
  db: DrizzleDb,
  entries: Array<{ id: string; attempts: number; error: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  const values = sql.join(
    entries.map((entry) => {
      const nextAttempts = entry.attempts + 1;
      const status = nextAttempts >= AVATAR_CLEANUP_MAX_ATTEMPTS ? "FAILED" : "PENDING";
      return sql`(${entry.id}::uuid, ${nextAttempts}::integer, ${entry.error.slice(0, AVATAR_CLEANUP_ERROR_MAX_LENGTH)}, ${status}::avatar_cleanup_status)`;
    }),
    sql`, `,
  );
  await db.execute(sql`
    UPDATE avatar_cleanup_jobs AS job
    SET attempts = measured.attempts,
        status = measured.status,
        last_error = measured.error,
        updated_at = now()
    FROM (VALUES ${values}) AS measured(id, attempts, error, status)
    WHERE job.id = measured.id
  `);
}
