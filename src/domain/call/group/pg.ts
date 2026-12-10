import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";
import type { DrizzleDb } from "../../../configs/database.js";
import { BusinessError } from "../../../utils/errors/business.js";
import { SystemError } from "../../../utils/errors/system.js";
import { conversationParticipants, conversations } from "../../conversation/schema.js";
import {
  messageNotHiddenForViewer,
  messageVisibleToParticipant,
} from "../../conversation/visibility.js";
import { messages } from "../../message/schema.js";
import { appendTimelineChanges } from "../../message/sync.pg.js";
import { users } from "../../user/schema.js";
import { toCursorPage } from "../../shared.js";
import {
  CALL_ACTIVE_LOCK_TTL_SECONDS,
  CALL_DISCONNECT_GRACE_MS,
  CALL_CLEANUP_BATCH_SIZE,
  CALL_CLEANUP_LEASE_MS,
  CALL_RING_LOCK_TTL_SECONDS,
  GROUP_CALL_MIN_MEMBERS,
  GROUP_CALL_LEASE_TTL_MS,
  GROUP_CALL_ORPHAN_GRACE_MS,
  GROUP_CALL_CLEANUP_RETRY_MS,
} from "../constants.js";
import {
  calls,
  callParticipants,
  callHistoryHiddenForUsers,
  callCleanupJobs,
  type Call,
  type CallCleanupJob,
} from "../schema.js";
import { groupCleanupJobs, reduceGroupCall } from "./lifecycle.js";
import type {
  GroupCallData,
  GroupCallRepository,
  GroupCallRow,
  GroupChange,
  GroupCommand,
  GroupMembershipScope,
  GroupStartInput,
  GroupTiming,
} from "./repository.js";

type Tx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
type Reader = Pick<DrizzleDb, "select" | "execute">;
const profile = {
  id: users.id,
  username: users.username,
  fullName: users.fullName,
  avatarUrl: users.avatarUrl,
};
const callee = alias(users, "history_callee");

const openGroup = and(
  eq(calls.kind, "GROUP"),
  inArray(calls.status, ["GROUP_INIT", "GROUP_ACTIVE"]),
);
const leaseValid = sql<boolean>`${calls.leaseExpiresAt} > clock_timestamp()`;
const orphaned = sql<boolean>`${calls.ownerInstanceId} IS NOT NULL AND ${calls.leaseExpiresAt} + ${GROUP_CALL_ORPHAN_GRACE_MS} * interval '1 millisecond' <= clock_timestamp()`;
const nextLease = sql`clock_timestamp() + ${GROUP_CALL_LEASE_TTL_MS} * interval '1 millisecond'`;

async function database<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (err instanceof BusinessError || err instanceof SystemError) throw err;
    const cause = typeof err === "object" && err !== null && "cause" in err ? err.cause : err;
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "23505")
      throw new BusinessError("CONFLICT");
    throw new SystemError("database", "Group call database operation failed", { cause: err });
  }
}

function groupRow(call: Call): GroupCallRow {
  if (
    call.kind !== "GROUP" ||
    call.calleeId !== null ||
    !["GROUP_INIT", "GROUP_ACTIVE", "COMPLETED"].includes(call.status)
  )
    throw new SystemError("database", "Invalid group call row");
  return { ...call, kind: "GROUP", calleeId: null, status: call.status as GroupCallRow["status"] };
}

export async function readGroupCalls(db: Reader, ids: readonly string[]): Promise<GroupCallData[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ call: calls, caller: profile, messageId: messages.id })
    .from(calls)
    .innerJoin(users, eq(users.id, calls.callerId))
    .innerJoin(messages, eq(messages.callId, calls.id))
    .where(and(eq(calls.kind, "GROUP"), inArray(calls.id, [...ids])));
  if (!rows.length) return [];
  const callIds = rows.map((row) => row.call.id);
  const roster = await db
    .select({
      participant: callParticipants,
      user: profile,
      hiddenForUser: callHistoryHiddenForUsers.userId,
      membership: sql<
        "ACTIVE" | "REVOKED"
      >`CASE WHEN ${conversationParticipants.userId} IS NOT NULL AND ${conversationParticipants.leftAt} IS NULL AND ${conversations.deletedAt} IS NULL AND ${users.isActive} THEN 'ACTIVE' ELSE 'REVOKED' END`,
      joinedCount: sql<number>`(count(*) FILTER (WHERE ${callParticipants.state} = 'JOINED') OVER (PARTITION BY ${callParticipants.callId}))::int`,
    })
    .from(callParticipants)
    .innerJoin(users, eq(users.id, callParticipants.userId))
    .innerJoin(calls, eq(calls.id, callParticipants.callId))
    .innerJoin(conversations, eq(conversations.id, calls.conversationId))
    .leftJoin(
      conversationParticipants,
      and(
        eq(conversationParticipants.conversationId, calls.conversationId),
        eq(conversationParticipants.userId, callParticipants.userId),
      ),
    )
    .leftJoin(
      callHistoryHiddenForUsers,
      and(
        eq(callHistoryHiddenForUsers.callId, calls.id),
        eq(callHistoryHiddenForUsers.userId, callParticipants.userId),
      ),
    )
    .where(inArray(callParticipants.callId, callIds))
    .orderBy(asc(callParticipants.userId));
  const cardViewers = await db
    .select({ callId: messages.callId, userId: conversationParticipants.userId })
    .from(messages)
    .innerJoin(
      conversationParticipants,
      eq(conversationParticipants.conversationId, messages.conversationId),
    )
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(users, eq(users.id, conversationParticipants.userId))
    .where(
      and(
        inArray(messages.callId, callIds),
        isNull(conversationParticipants.leftAt),
        isNull(conversations.deletedAt),
        eq(users.isActive, true),
        messageVisibleToParticipant(
          eq(conversationParticipants.conversationId, messages.conversationId),
        ),
        messageNotHiddenForViewer(sql`${messages.id}`, sql`${conversationParticipants.userId}`),
      ),
    );
  return rows.map((row) => {
    const members = roster.filter((member) => member.participant.callId === row.call.id);
    const participants = members.map((member) => ({
      ...member.participant,
      user: member.user,
      membership: member.membership,
    }));
    return {
      call: groupRow(row.call),
      caller: row.caller,
      placeholderMessageId: row.messageId,
      participants,
      joinedCount: members[0]?.joinedCount ?? 0,
      liveUserIds: participants
        .filter((member) => member.membership === "ACTIVE")
        .map((member) => member.userId),
      cardUserIds: cardViewers
        .filter((viewer) => viewer.callId === row.call.id)
        .map((viewer) => viewer.userId),
      historyUserIds: members
        .filter((member) => member.hiddenForUser === null)
        .map((member) => member.participant.userId),
    };
  });
}

async function busy(
  db: Reader,
  userIds: readonly string[],
  exceptCallId?: string,
): Promise<boolean> {
  if (!userIds.length) return false;
  const [row] = await db
    .select({ id: calls.id })
    .from(calls)
    .where(
      and(
        exceptCallId ? sql`${calls.id} <> ${exceptCallId}::uuid` : undefined,
        or(
          and(
            eq(calls.kind, "DIRECT"),
            or(inArray(calls.callerId, [...userIds]), inArray(calls.calleeId, [...userIds])),
            sql`((${calls.status} IN ('INITIATED', 'RINGING') AND ${calls.startedAt} >= now() - ${CALL_RING_LOCK_TTL_SECONDS} * interval '1 second') OR (${calls.status} = 'ACCEPTED' AND coalesce(${calls.answeredAt}, ${calls.startedAt}) > now() - ${CALL_ACTIVE_LOCK_TTL_SECONDS} * interval '1 second'))`,
          ),
          and(
            eq(calls.kind, "GROUP"),
            inArray(calls.status, ["GROUP_INIT", "GROUP_ACTIVE"]),
            sql`EXISTS (SELECT 1 FROM ${callParticipants} WHERE ${callParticipants.callId} = ${calls.id} AND ${inArray(callParticipants.userId, [...userIds])} AND ${callParticipants.state} IN ('ACCEPTED', 'JOINED', 'RECONNECTING'))`,
          ),
        ),
      ),
    )
    .limit(1);
  return Boolean(row);
}

function participantChanged(
  a: GroupCallData["participants"][number],
  b: GroupCallData["participants"][number],
): boolean {
  return (
    a.state !== b.state ||
    a.isHost !== b.isHost ||
    a.joinAttemptId !== b.joinAttemptId ||
    a.acceptedAt?.getTime() !== b.acceptedAt?.getTime() ||
    a.joinedAt?.getTime() !== b.joinedAt?.getTime() ||
    a.leftAt?.getTime() !== b.leftAt?.getTime() ||
    a.reconnectExpiresAt?.getTime() !== b.reconnectExpiresAt?.getTime()
  );
}

async function applyLocked(
  tx: Tx,
  before: GroupCallData,
  command: GroupCommand,
  timing: GroupTiming,
): Promise<GroupChange> {
  const draft = reduceGroupCall(before, command, timing);
  const changed = draft.participants.filter((member) => {
    const original = before.participants.find((row) => row.userId === member.userId);
    return original && participantChanged(original, member);
  });
  const callChanged =
    draft.call.status !== before.call.status ||
    draft.call.answeredAt?.getTime() !== before.call.answeredAt?.getTime();
  if (!changed.length && !callChanged)
    return { before, after: before, outcome: "UNCHANGED", command };
  if (
    changed.some(
      (member) =>
        member.isHost !== before.participants.find((row) => row.userId === member.userId)?.isHost,
    )
  )
    await tx
      .update(callParticipants)
      .set({ isHost: false })
      .where(eq(callParticipants.callId, before.call.id));
  if (changed.length) {
    const values = sql.join(
      changed.map(
        (member) =>
          sql`(${member.userId}::uuid, ${member.state}::call_participant_state, ${member.isHost}::boolean, ${member.acceptedAt}::timestamptz, ${member.joinedAt}::timestamptz, ${member.leftAt}::timestamptz, ${member.joinAttemptId}::uuid, ${member.reconnectExpiresAt}::timestamptz)`,
      ),
      sql`, `,
    );
    await tx.execute(
      sql`UPDATE ${callParticipants} SET state = patch.state, is_host = patch.is_host, accepted_at = patch.accepted_at, joined_at = patch.joined_at, left_at = patch.left_at, join_attempt_id = patch.join_attempt_id, reconnect_expires_at = patch.reconnect_expires_at FROM (VALUES ${values}) AS patch(user_id, state, is_host, accepted_at, joined_at, left_at, join_attempt_id, reconnect_expires_at) WHERE ${callParticipants.callId} = ${before.call.id}::uuid AND ${callParticipants.userId} = patch.user_id`,
    );
  }
  if (callChanged)
    await tx
      .update(calls)
      .set({
        status: draft.call.status,
        answeredAt: draft.call.answeredAt,
        endedAt: draft.call.endedAt,
        endReason: draft.call.endReason,
      })
      .where(eq(calls.id, before.call.id));
  const cleanup = groupCleanupJobs(before, draft);
  if (cleanup.length) await tx.insert(callCleanupJobs).values(cleanup).onConflictDoNothing();
  await appendTimelineChanges(tx, before.call.conversationId, [
    { id: before.placeholderMessageId, kind: "updated" },
  ]);
  const [after] = await readGroupCalls(tx, [before.call.id]);
  if (!after) throw new SystemError("database", "Group call disappeared during transition");
  return { before, after, outcome: "CHANGED", command };
}

/** Conversation row must already be locked by the caller; no network side effects occur here. */
export async function revokeGroupCallMembership(
  tx: Tx,
  conversationId: string,
  userIds: readonly string[],
  disband: boolean,
  scope?: GroupMembershipScope,
): Promise<void> {
  const [open] = await tx
    .select({ id: calls.id })
    .from(calls)
    .where(
      and(
        eq(calls.conversationId, conversationId),
        eq(calls.kind, "GROUP"),
        inArray(calls.status, ["GROUP_INIT", "GROUP_ACTIVE"]),
      ),
    )
    .for("update");
  if (!open) return;
  await tx
    .select({ userId: callParticipants.userId })
    .from(callParticipants)
    .where(eq(callParticipants.callId, open.id))
    .orderBy(asc(callParticipants.userId))
    .for("update");
  const [before] = await readGroupCalls(tx, [open.id]);
  if (!before) throw new SystemError("database", "Open group call has no card");
  const change = await applyLocked(
    tx,
    before,
    { type: "revoke", userIds, reason: disband ? "GROUP_DISBANDED" : "MEMBERSHIP_REVOKED" },
    scope?.timing ?? { now: new Date() },
  );
  scope?.changes.push(change);
}

@Injectable()
export class GroupCallPgRepository implements GroupCallRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async start(input: GroupStartInput): Promise<GroupCallData> {
    return database(() =>
      this.db.transaction(async (tx) => {
        const [conversation] = await tx
          .select()
          .from(conversations)
          .where(
            and(
              eq(conversations.id, input.conversationId),
              eq(conversations.kind, "GROUP"),
              isNull(conversations.deletedAt),
            ),
          )
          .for("update");
        if (!conversation) throw new BusinessError("CONVERSATION_NOT_FOUND");
        const members = await tx
          .select({ userId: users.id })
          .from(conversationParticipants)
          .innerJoin(users, eq(users.id, conversationParticipants.userId))
          .where(
            and(
              eq(conversationParticipants.conversationId, input.conversationId),
              isNull(conversationParticipants.leftAt),
              eq(users.isActive, true),
            ),
          )
          .orderBy(asc(users.id));
        if (!members.some((member) => member.userId === input.callerId))
          throw new BusinessError("NOT_PARTICIPANT");
        if (members.length < GROUP_CALL_MIN_MEMBERS) throw new BusinessError("BAD_REQUEST");
        if (await busy(tx, [input.callerId])) throw new BusinessError("CALL_USER_BUSY");
        const [inserted] = await tx
          .insert(calls)
          .values({
            id: input.id,
            conversationId: input.conversationId,
            callerId: input.callerId,
            kind: "GROUP",
            media: input.media,
            status: "GROUP_INIT",
            startedAt: input.now,
            ownerInstanceId: input.ownerInstanceId,
            leaseExpiresAt: nextLease,
          })
          .onConflictDoNothing()
          .returning();
        if (!inserted) throw new BusinessError("CONFLICT");
        await tx
          .insert(callParticipants)
          .values(
            members.map((member) => ({
              callId: input.id,
              userId: member.userId,
              invitedAt: input.now,
              ...(member.userId === input.callerId
                ? {
                    state: "ACCEPTED" as const,
                    isHost: true,
                    acceptedAt: input.now,
                    joinAttemptId: input.attemptId,
                  }
                : {}),
            })),
          )
          .onConflictDoNothing();
        const messageId = uuidv7();
        await tx.insert(messages).values({
          id: messageId,
          kind: "CALL",
          callId: input.id,
          conversationId: input.conversationId,
          senderId: input.callerId,
          createdAt: input.now,
        });
        await appendTimelineChanges(tx, input.conversationId, [{ id: messageId, kind: "created" }]);
        const [data] = await readGroupCalls(tx, [input.id]);
        if (!data) throw new SystemError("database", "New group call has no card");
        return data;
      }),
    );
  }

  async findByIds(callIds: readonly string[]): Promise<GroupCallData[]> {
    if (!callIds.length) return [];
    return database(() =>
      this.db.transaction((tx) => readGroupCalls(tx, callIds), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    );
  }

  async findRelevant(userId: string): Promise<GroupCallData[]> {
    return database(() =>
      this.db.transaction(
        async (tx) => {
          const rows = await tx
            .select({ id: calls.id })
            .from(calls)
            .innerJoin(
              callParticipants,
              and(eq(callParticipants.callId, calls.id), eq(callParticipants.userId, userId)),
            )
            .where(
              and(eq(calls.kind, "GROUP"), inArray(calls.status, ["GROUP_INIT", "GROUP_ACTIVE"])),
            );
          return readGroupCalls(
            tx,
            rows.map((row) => row.id),
          );
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    );
  }

  async mutate(callId: string, command: GroupCommand, timing: GroupTiming): Promise<GroupChange> {
    return database(() =>
      this.db.transaction(async (tx) => {
        const [lookup] = await tx
          .select({ conversationId: calls.conversationId })
          .from(calls)
          .where(and(eq(calls.id, callId), eq(calls.kind, "GROUP")));
        if (!lookup) throw new BusinessError("CALL_NOT_FOUND");
        await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.id, lookup.conversationId))
          .for("update");
        const [lease] = await tx
          .select({ id: calls.id, ownerInstanceId: calls.ownerInstanceId, leaseValid, orphaned })
          .from(calls)
          .where(eq(calls.id, callId))
          .for("update");
        await tx
          .select({ userId: callParticipants.userId })
          .from(callParticipants)
          .where(eq(callParticipants.callId, callId))
          .orderBy(asc(callParticipants.userId))
          .for("update");
        const [before] = await readGroupCalls(tx, [callId]);
        if (!before) throw new BusinessError("CALL_NOT_FOUND");
        // Recheck under the call lock: a heartbeat may have won since candidate selection.
        if (
          (command.type === "failure" && !lease?.orphaned) ||
          (timing.ownerInstanceId &&
            (lease?.ownerInstanceId !== timing.ownerInstanceId || !lease.leaseValid))
        )
          return { before, after: before, outcome: "UNCHANGED", command };
        if (command.type === "join" && (await busy(tx, [command.userId], callId)))
          throw new BusinessError("CALL_USER_BUSY");
        return applyLocked(tx, before, command, timing);
      }),
    );
  }

  /** Old group calls stored grace only in RAM; persist one bounded grace before restoring timers. */
  async backfillReconnectDeadlines(): Promise<void> {
    await database(() =>
      this.db
        .update(callParticipants)
        .set({
          reconnectExpiresAt: sql`clock_timestamp() + ${CALL_DISCONNECT_GRACE_MS} * interval '1 millisecond'`,
        })
        .where(
          and(
            eq(callParticipants.state, "RECONNECTING"),
            isNull(callParticipants.reconnectExpiresAt),
            inArray(
              callParticipants.callId,
              this.db.select({ id: calls.id }).from(calls).where(openGroup),
            ),
          ),
        ),
    );
  }

  async claimCleanupJobs(leaseToken: string, callId?: string): Promise<CallCleanupJob[]> {
    return database(async () => {
      const result = await this.db.execute<CallCleanupJob>(sql`
        WITH candidates AS (
          SELECT id FROM ${callCleanupJobs}
          WHERE call_kind = 'GROUP'
            AND (lease_expires_at IS NULL OR lease_expires_at <= statement_timestamp())
            AND ${callId ? sql`call_id = ${callId}::uuid` : sql`next_attempt_at <= statement_timestamp()`}
          ORDER BY next_attempt_at, id
          FOR UPDATE SKIP LOCKED LIMIT ${CALL_CLEANUP_BATCH_SIZE}
        )
        UPDATE ${callCleanupJobs} AS job
        SET lease_token = ${leaseToken}::uuid,
            lease_expires_at = clock_timestamp() + ${CALL_CLEANUP_LEASE_MS} * interval '1 millisecond',
            attempts = job.attempts + 1
        FROM candidates WHERE job.id = candidates.id
        RETURNING job.id, job.call_kind AS "callKind", job.call_id AS "callId",
          job.user_id AS "userId", job.join_attempt_id AS "joinAttemptId", job.operation,
          job.attempts, job.next_attempt_at AS "nextAttemptAt", job.lease_token AS "leaseToken",
          job.lease_expires_at AS "leaseExpiresAt", job.created_at AS "createdAt"
      `);
      return result.rows;
    });
  }

  async settleCleanupJobs(
    leaseToken: string,
    completed: string[],
    failed: string[],
  ): Promise<void> {
    await database(() =>
      Promise.all([
        ...(completed.length
          ? [
              this.db
                .delete(callCleanupJobs)
                .where(
                  and(
                    eq(callCleanupJobs.callKind, "GROUP"),
                    eq(callCleanupJobs.leaseToken, leaseToken),
                    inArray(callCleanupJobs.id, completed),
                  ),
                ),
            ]
          : []),
        ...(failed.length
          ? [
              this.db
                .update(callCleanupJobs)
                .set({
                  leaseToken: null,
                  leaseExpiresAt: null,
                  nextAttemptAt: sql`clock_timestamp() + ${GROUP_CALL_CLEANUP_RETRY_MS} * interval '1 millisecond'`,
                })
                .where(
                  and(
                    eq(callCleanupJobs.callKind, "GROUP"),
                    eq(callCleanupJobs.leaseToken, leaseToken),
                    inArray(callCleanupJobs.id, failed),
                  ),
                ),
            ]
          : []),
      ]),
    );
  }

  async findOrphaned(): Promise<GroupCallData[]> {
    return database(() =>
      this.db.transaction(
        async (tx) => {
          const rows = await tx
            .select({ id: calls.id })
            .from(calls)
            .where(and(openGroup, orphaned));
          return readGroupCalls(
            tx,
            rows.map((row) => row.id),
          );
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    );
  }

  async renewLeases(ownerInstanceId: string): Promise<string[]> {
    return database(async () => {
      const rows = await this.db
        .update(calls)
        .set({ ownerInstanceId, leaseExpiresAt: nextLease })
        .where(
          and(
            openGroup,
            or(
              and(eq(calls.ownerInstanceId, ownerInstanceId), leaseValid),
              // Older calls with no lease are adopted, never assumed to be orphaned.
              and(isNull(calls.ownerInstanceId), isNull(calls.leaseExpiresAt)),
            ),
          ),
        )
        .returning({ id: calls.id });
      return rows.map((row) => row.id);
    });
  }

  async hasBusyUsers(userIds: readonly string[], exceptCallId?: string): Promise<boolean> {
    return database(() => busy(this.db, userIds, exceptCallId));
  }

  async history(userId: string, limit: number, cursor?: string, conversationId?: string) {
    return database(async () => {
      const page = await this.db
        .select({
          call: calls,
          caller: profile,
          callee: {
            id: callee.id,
            username: callee.username,
            fullName: callee.fullName,
            avatarUrl: callee.avatarUrl,
          },
        })
        .from(calls)
        .leftJoin(users, eq(users.id, calls.callerId))
        .leftJoin(callee, eq(callee.id, calls.calleeId))
        .where(
          and(
            sql`NOT EXISTS (SELECT 1 FROM ${callHistoryHiddenForUsers} WHERE ${callHistoryHiddenForUsers.callId} = ${calls.id} AND ${callHistoryHiddenForUsers.userId} = ${userId}::uuid)`,
            or(
              and(
                eq(calls.kind, "DIRECT"),
                or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
              ),
              and(
                eq(calls.kind, "GROUP"),
                sql`EXISTS (SELECT 1 FROM ${callParticipants} WHERE ${callParticipants.callId} = ${calls.id} AND ${callParticipants.userId} = ${userId}::uuid)`,
              ),
            ),
            conversationId ? eq(calls.conversationId, conversationId) : undefined,
            cursor
              ? sql`ROW(${calls.startedAt}, ${calls.id}) < (SELECT started_at, id FROM ${calls} WHERE id = ${cursor}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(calls.startedAt), desc(calls.id))
        .limit(limit + 1);
      return toCursorPage(
        page.map((row) => ({
          ...row.call,
          ...(row.caller && { caller: row.caller }),
          ...(row.callee && { callee: row.callee }),
        })),
        limit,
        (row) => row.id,
      );
    });
  }

  async hide(callId: string, userId: string): Promise<boolean> {
    return database(async () => {
      const result = await this.db
        .insert(callHistoryHiddenForUsers)
        .select(
          this.db
            .select({
              callId: calls.id,
              userId: sql<string>`${userId}::uuid`.as("user_id"),
              hiddenAt: sql<Date>`now()`.as("hidden_at"),
            })
            .from(calls)
            .innerJoin(
              callParticipants,
              and(eq(callParticipants.callId, calls.id), eq(callParticipants.userId, userId)),
            )
            .where(
              and(eq(calls.id, callId), eq(calls.kind, "GROUP"), eq(calls.status, "COMPLETED")),
            ),
        )
        .onConflictDoNothing();
      return (result.rowCount ?? 0) > 0;
    });
  }

  async hideAll(userId: string): Promise<boolean> {
    return database(async () => {
      const result = await this.db
        .insert(callHistoryHiddenForUsers)
        .select(
          this.db
            .select({
              callId: calls.id,
              userId: sql<string>`${userId}::uuid`.as("user_id"),
              hiddenAt: sql<Date>`now()`.as("hidden_at"),
            })
            .from(calls)
            .innerJoin(
              callParticipants,
              and(eq(callParticipants.callId, calls.id), eq(callParticipants.userId, userId)),
            )
            .where(and(eq(calls.kind, "GROUP"), eq(calls.status, "COMPLETED"))),
        )
        .onConflictDoNothing();
      return (result.rowCount ?? 0) > 0;
    });
  }
}
