import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { callCleanupJobs, type CallCleanupJob } from "./schema.js";
import {
  CALL_CLEANUP_BATCH_SIZE,
  CALL_CLEANUP_LEASE_MS,
  CALL_CLEANUP_RETRY_MS,
} from "./constants.js";

@Injectable()
export class DirectCallCleanupPgRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async claim(leaseToken: string): Promise<CallCleanupJob[]> {
    const result = await this.db.execute<CallCleanupJob>(sql`
      WITH candidates AS (
        SELECT id FROM ${callCleanupJobs} WHERE call_kind = 'DIRECT'
          AND (lease_expires_at IS NULL OR lease_expires_at <= statement_timestamp())
          AND next_attempt_at <= statement_timestamp()
        ORDER BY next_attempt_at, id FOR UPDATE SKIP LOCKED LIMIT ${CALL_CLEANUP_BATCH_SIZE}
      )
      UPDATE ${callCleanupJobs} AS job SET lease_token = ${leaseToken}::uuid,
        lease_expires_at = statement_timestamp() + (${CALL_CLEANUP_LEASE_MS} * interval '1 millisecond')
      FROM candidates WHERE job.id = candidates.id
      RETURNING job.id, job.call_kind AS "callKind", job.call_id AS "callId", job.user_id AS "userId",
        job.join_attempt_id AS "joinAttemptId", job.operation, job.attempts,
        job.next_attempt_at AS "nextAttemptAt", job.lease_token AS "leaseToken",
        job.lease_expires_at AS "leaseExpiresAt", job.created_at AS "createdAt"
    `);
    return result.rows;
  }

  async settle(leaseToken: string, completed: string[], failed: string[]): Promise<void> {
    await Promise.all([
      completed.length
        ? this.db
            .delete(callCleanupJobs)
            .where(
              and(
                eq(callCleanupJobs.callKind, "DIRECT"),
                eq(callCleanupJobs.leaseToken, leaseToken),
                inArray(callCleanupJobs.id, completed),
              ),
            )
        : Promise.resolve(),
      failed.length
        ? this.db
            .update(callCleanupJobs)
            .set({
              leaseToken: null,
              leaseExpiresAt: null,
              attempts: sql`${callCleanupJobs.attempts} + 1`,
              nextAttemptAt: sql`statement_timestamp() + (${CALL_CLEANUP_RETRY_MS} * interval '1 millisecond')`,
            })
            .where(
              and(
                eq(callCleanupJobs.callKind, "DIRECT"),
                eq(callCleanupJobs.leaseToken, leaseToken),
                inArray(callCleanupJobs.id, failed),
              ),
            )
        : Promise.resolve(),
    ]);
  }
}
