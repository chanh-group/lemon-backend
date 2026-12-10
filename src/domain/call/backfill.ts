import { CALL_STATUS } from "./constants.js";
import { and, asc, eq, gt, inArray, notExists } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { messages } from "../message/schema.js";
import { appendCreatedTimelineMessages } from "../message/sync.pg.js";
import { calls } from "./schema.js";

const TERMINAL = [
  CALL_STATUS.REJECTED,
  CALL_STATUS.MISSED,
  CALL_STATUS.CANCELLED,
  CALL_STATUS.COMPLETED,
  CALL_STATUS.FAILED,
] as const;

/** Populate historical call markers without changing conversation previews or unread state. */
export async function backfillCallEvents(
  db: DrizzleDb,
  options: {
    dryRun?: boolean;
    batchSize?: number;
    onProgress?: (examined: number, inserted: number) => void;
  } = {},
): Promise<{ examined: number; inserted: number }> {
  const batchSize = Math.min(Math.max(options.batchSize ?? 250, 1), 1000);
  let cursor: string | undefined;
  let examined = 0;
  let inserted = 0;

  for (;;) {
    const rows = await db
      .select({
        id: calls.id,
        conversationId: calls.conversationId,
        callerId: calls.callerId,
        startedAt: calls.startedAt,
        endedAt: calls.endedAt,
      })
      .from(calls)
      .where(
        and(
          eq(calls.kind, "DIRECT"),
          inArray(calls.status, TERMINAL),
          cursor ? gt(calls.id, cursor) : undefined,
          notExists(
            db.select({ id: messages.id }).from(messages).where(eq(messages.callId, calls.id)),
          ),
        ),
      )
      .orderBy(asc(calls.id))
      .limit(batchSize);

    if (rows.length === 0) break;
    examined += rows.length;
    cursor = rows[rows.length - 1]!.id;
    if (!options.dryRun) {
      inserted += await db.transaction(async (tx) => {
        const created = await tx
          .insert(messages)
          .values(
            rows.map((call) => ({
              conversationId: call.conversationId,
              senderId: call.callerId,
              kind: "CALL" as const,
              callId: call.id,
              createdAt: call.endedAt ?? call.startedAt,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: messages.id, conversationId: messages.conversationId });
        await appendCreatedTimelineMessages(tx, created);
        return created.length;
      });
    }
    options.onProgress?.(examined, inserted);
  }
  return { examined, inserted };
}
