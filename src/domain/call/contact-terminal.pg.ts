import { and, asc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { calls, callCleanupJobs, type Call } from "./schema.js";
import { ACTIVE_CALL_STATUSES } from "./constants.js";
import { messages } from "../message/schema.js";
import { appendCreatedTimelineMessages } from "../message/sync.pg.js";
import { lockConversationForWrite } from "../message/write-locks.pg.js";
import { conversations } from "../conversation/schema.js";
import {
  lockContactPair,
  assertContactInTransaction,
  type ContactTransaction,
} from "../friend/policy.pg.js";
import { CALL_CLEANUP_BATCH_SIZE, CALL_END_REASON } from "./constants.js";

export async function writeDirectCallMarkers(
  tx: ContactTransaction,
  terminalCalls: Call[],
): Promise<void> {
  if (terminalCalls.length === 0) return;
  const inserted = await tx
    .insert(messages)
    .values(
      terminalCalls.map((call) => ({
        conversationId: call.conversationId,
        senderId: call.callerId,
        kind: "CALL" as const,
        callId: call.id,
        createdAt: call.endedAt ?? call.startedAt,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: messages.id, conversationId: messages.conversationId });
  await appendCreatedTimelineMessages(tx, inserted);
}

/** Caller holds the canonical pair lock. Group calls are deliberately excluded. */
export async function terminateBlockedDirectCalls(
  tx: ContactTransaction,
  actorId: string,
  peerId: string,
): Promise<Call[]> {
  const targets = await tx
    .select({ id: calls.id, conversationId: calls.conversationId })
    .from(calls)
    .where(
      and(
        eq(calls.kind, "DIRECT"),
        inArray(calls.status, ACTIVE_CALL_STATUSES),
        or(
          and(eq(calls.callerId, actorId), eq(calls.calleeId, peerId)),
          and(eq(calls.callerId, peerId), eq(calls.calleeId, actorId)),
        ),
      ),
    )
    .orderBy(asc(calls.conversationId), asc(calls.id));
  const ended: Call[] = [];
  for (const target of targets) {
    await lockConversationForWrite(
      tx,
      target.conversationId,
      { id: conversations.id },
      { mode: "update" },
    );
    const [row] = await tx
      .update(calls)
      .set({
        status: sql`CASE WHEN ${calls.status} = 'ACCEPTED' THEN 'COMPLETED'::call_status ELSE 'FAILED'::call_status END`,
        endedAt: sql`clock_timestamp()`,
        endReason: CALL_END_REASON.CONTACT_UNAVAILABLE,
      })
      .where(
        and(
          eq(calls.id, target.id),
          eq(calls.kind, "DIRECT"),
          inArray(calls.status, ACTIVE_CALL_STATUSES),
        ),
      )
      .returning();
    if (row) ended.push(row);
  }
  await writeDirectCallMarkers(tx, ended);
  if (ended.length > 0)
    await tx
      .insert(callCleanupJobs)
      .values(
        ended.flatMap((call) => [
          { callKind: "DIRECT" as const, callId: call.id, operation: "DELETE_ROOM" as const },
          ...[call.callerId, call.calleeId!].map((userId) => ({
            callKind: "DIRECT" as const,
            callId: call.id,
            userId,
            operation: "RELEASE_LOCK" as const,
          })),
        ]),
      )
      .onConflictDoNothing();
  return ended;
}

export async function lockDirectCallWrite(
  tx: ContactTransaction,
  callId: string,
  requireContact: boolean,
) {
  const [target] = await tx
    .select({
      callerId: calls.callerId,
      calleeId: calls.calleeId,
      conversationId: calls.conversationId,
    })
    .from(calls)
    .where(and(eq(calls.id, callId), eq(calls.kind, "DIRECT")))
    .limit(1);
  if (!target?.calleeId) return;
  await lockContactPair(tx, target.callerId, target.calleeId);
  if (requireContact) await assertContactInTransaction(tx, target.callerId, target.calleeId);
  await lockConversationForWrite(
    tx,
    target.conversationId,
    { id: conversations.id },
    { mode: "update" },
  );
  return target;
}

export async function lockStaleDirectCallTargets(
  tx: ContactTransaction,
  thresholdDate: Date,
  activeThreshold: Date,
): Promise<string[]> {
  const acceptedAt = sql`coalesce(${calls.answeredAt}, ${calls.startedAt})`;
  const targets = await tx
    .select({
      id: calls.id,
      callerId: calls.callerId,
      calleeId: calls.calleeId,
      conversationId: calls.conversationId,
    })
    .from(calls)
    .where(
      and(
        eq(calls.kind, "DIRECT"),
        or(
          and(inArray(calls.status, ["INITIATED", "RINGING"]), lt(calls.startedAt, thresholdDate)),
          and(eq(calls.status, "ACCEPTED"), lte(acceptedAt, activeThreshold)),
        ),
      ),
    )
    .limit(CALL_CLEANUP_BATCH_SIZE);
  const pairs = new Map(
    targets.map((row) => [[row.callerId, row.calleeId!].sort().join(":"), row]),
  );
  for (const [, row] of [...pairs.entries()].sort(([a], [b]) => a.localeCompare(b)))
    await lockContactPair(tx, row.callerId, row.calleeId!);
  for (const conversationId of [...new Set(targets.map((row) => row.conversationId))].sort())
    await lockConversationForWrite(
      tx,
      conversationId,
      { id: conversations.id },
      { mode: "update" },
    );
  return targets.map((row) => row.id);
}
