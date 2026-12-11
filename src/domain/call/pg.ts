import { lockDirectContact } from "../friend/policy.pg.js";
import { lockConversationForWrite } from "../message/write-locks.pg.js";
import { conversations } from "../conversation/schema.js";
import {
  lockDirectCallWrite,
  lockStaleDirectCallTargets,
  writeDirectCallMarkers,
} from "./contact-terminal.pg.js";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, desc, eq, gte, gt, inArray, lte, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DrizzleDb } from "../../configs/database.js";
import { SystemError } from "../../utils/errors/system.js";
import { users } from "../user/schema.js";
import { toCursorPage, type CursorPage } from "../shared.js";
import {
  CALL_ACTIVE_LOCK_TTL_SECONDS,
  CALL_STATUS,
  CALL_END_REASON,
  CALL_RING_LOCK_TTL_SECONDS,
  DEFAULT_CALL_PAGE_SIZE,
  MAX_CALL_PAGE_SIZE,
} from "./constants.js";
import type { CallRepository, CreateCallInput, UpdateCallStatusInput } from "./repository.js";
import { callHistoryHiddenForUsers, calls, type Call } from "./schema.js";
import type { CallStatus, CallWithUsers } from "./types.js";

const callerAlias = alias(users, "call_caller");
const calleeAlias = alias(users, "call_callee");
type DbTx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
const TERMINAL_STATUSES: ReadonlyArray<Call["status"]> = [
  CALL_STATUS.REJECTED,
  CALL_STATUS.MISSED,
  CALL_STATUS.CANCELLED,
  CALL_STATUS.COMPLETED,
  CALL_STATUS.FAILED,
];

function mapRow(row: {
  call: Call;
  caller: { id: string; username: string; fullName: string; avatarUrl: string | null } | null;
  callee: { id: string; username: string; fullName: string; avatarUrl: string | null } | null;
}): CallWithUsers {
  const { calleeId, status } = row.call;
  if (
    row.call.kind !== "DIRECT" ||
    calleeId === null ||
    status === "GROUP_INIT" ||
    status === "GROUP_ACTIVE"
  ) {
    throw new SystemError("database", "Invalid direct call row");
  }
  return {
    ...row.call,
    calleeId,
    status,
    ...(row.caller && { caller: row.caller }),
    ...(row.callee && { callee: row.callee }),
  };
}

// Call lifecycle, terminal markers and CallWithUsers consume these fields.
const callColumns = {
  id: calls.id,
  kind: calls.kind,
  conversationId: calls.conversationId,
  callerId: calls.callerId,
  calleeId: calls.calleeId,
  media: calls.media,
  status: calls.status,
  startedAt: calls.startedAt,
  answeredAt: calls.answeredAt,
  endedAt: calls.endedAt,
  endReason: calls.endReason,
  ownerInstanceId: calls.ownerInstanceId,
  leaseExpiresAt: calls.leaseExpiresAt,
  durationSecs: calls.durationSecs,
};

@Injectable()
export class CallPgRepository implements CallRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  private async insertCallEvents(tx: DbTx, terminalCalls: Call[]): Promise<void> {
    await writeDirectCallMarkers(tx, terminalCalls);
  }

  private notHiddenForUser(userId: string) {
    return sql`NOT EXISTS (SELECT 1 FROM call_history_hidden_for_users h
      WHERE h.call_id = ${calls.id} AND h.user_id = ${userId}::uuid)`;
  }

  async isHiddenForUser(callId: string, userId: string): Promise<boolean> {
    const [historyHidden] = await this.db
      .select({ callId: callHistoryHiddenForUsers.callId })
      .from(callHistoryHiddenForUsers)
      .where(
        and(
          eq(callHistoryHiddenForUsers.callId, callId),
          eq(callHistoryHiddenForUsers.userId, userId),
        ),
      )
      .limit(1);
    return Boolean(historyHidden);
  }

  async hideHistoryForUser(callId: string, userId: string): Promise<boolean> {
    const result = await this.db
      .insert(callHistoryHiddenForUsers)
      .values({ callId, userId })
      .onConflictDoNothing();
    return (result.rowCount ?? 0) > 0;
  }

  async hideAllHistoryForUser(userId: string): Promise<boolean> {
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
          .where(
            and(
              eq(calls.kind, "DIRECT"),
              or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
              inArray(calls.status, TERMINAL_STATUSES),
            ),
          ),
      )
      .onConflictDoNothing();
    return (result.rowCount ?? 0) > 0;
  }

  async createCall(input: CreateCallInput): Promise<CallWithUsers> {
    const inserted = await this.db.transaction(async (tx) => {
      await lockDirectContact(tx, input.conversationId, input.callerId);
      await lockConversationForWrite(
        tx,
        input.conversationId,
        { id: conversations.id },
        { mode: "update", activeOnly: true },
      );
      const [inserted] = await tx
        .insert(calls)
        .values({
          ...(input.id && { id: input.id }),
          kind: "DIRECT",
          conversationId: input.conversationId,
          callerId: input.callerId,
          calleeId: input.calleeId,
          media: input.media,
          status: input.status ?? CALL_STATUS.INITIATED,
        })
        .returning(callColumns);
      return inserted;
    });

    if (!inserted) {
      throw new SystemError("database", "Failed to insert direct call");
    }

    const callWithUsers = await this.findById(inserted.id);
    if (!callWithUsers) {
      return mapRow({ call: inserted, caller: null, callee: null });
    }
    return callWithUsers;
  }

  async findById(callId: string): Promise<CallWithUsers | null> {
    const [row] = await this.db
      .select({
        call: callColumns,
        caller: {
          id: callerAlias.id,
          username: callerAlias.username,
          fullName: callerAlias.fullName,
          avatarUrl: callerAlias.avatarUrl,
        },
        callee: {
          id: calleeAlias.id,
          username: calleeAlias.username,
          fullName: calleeAlias.fullName,
          avatarUrl: calleeAlias.avatarUrl,
        },
      })
      .from(calls)
      .leftJoin(callerAlias, eq(calls.callerId, callerAlias.id))
      .leftJoin(calleeAlias, eq(calls.calleeId, calleeAlias.id))
      .where(and(eq(calls.id, callId), eq(calls.kind, "DIRECT")));

    return row ? mapRow(row) : null;
  }

  async findActiveCallForUser(userId: string): Promise<CallWithUsers | null> {
    const ringThreshold = new Date(Date.now() - CALL_RING_LOCK_TTL_SECONDS * 1000);
    const activeThreshold = new Date(Date.now() - CALL_ACTIVE_LOCK_TTL_SECONDS * 1000);
    const acceptedAt = sql`coalesce(${calls.answeredAt}, ${calls.startedAt})`;
    // One query per side so each uses its (caller_id|callee_id, status,
    // started_at) index instead of a BitmapOr over both.
    const activeCondition = or(
      and(eq(calls.status, CALL_STATUS.ACCEPTED), gt(acceptedAt, activeThreshold)),
      and(
        inArray(calls.status, [CALL_STATUS.INITIATED, CALL_STATUS.RINGING]),
        gte(calls.startedAt, ringThreshold),
      ),
    );
    const selection = {
      call: callColumns,
      caller: {
        id: callerAlias.id,
        username: callerAlias.username,
        fullName: callerAlias.fullName,
        avatarUrl: callerAlias.avatarUrl,
      },
      callee: {
        id: calleeAlias.id,
        username: calleeAlias.username,
        fullName: calleeAlias.fullName,
        avatarUrl: calleeAlias.avatarUrl,
      },
    };
    const findSide = (column: typeof calls.callerId | typeof calls.calleeId) =>
      this.db
        .select(selection)
        .from(calls)
        .leftJoin(callerAlias, eq(calls.callerId, callerAlias.id))
        .leftJoin(calleeAlias, eq(calls.calleeId, calleeAlias.id))
        .where(and(eq(calls.kind, "DIRECT"), eq(column, userId), activeCondition))
        .orderBy(desc(calls.startedAt), desc(calls.id))
        .limit(1);

    const [asCaller, asCallee] = await Promise.all([
      findSide(calls.callerId),
      findSide(calls.calleeId),
    ]);
    const rows = [...asCaller, ...asCallee];
    if (rows.length === 0) return null;
    rows.sort(
      (a, b) =>
        b.call.startedAt.getTime() - a.call.startedAt.getTime() || (a.call.id < b.call.id ? 1 : -1),
    );
    return mapRow(rows[0]!);
  }

  async findByIds(callIds: readonly string[], userId: string): Promise<CallWithUsers[]> {
    if (!callIds.length) return [];
    const rows = await this.db
      .select({
        call: calls,
        caller: {
          id: callerAlias.id,
          username: callerAlias.username,
          fullName: callerAlias.fullName,
          avatarUrl: callerAlias.avatarUrl,
        },
        callee: {
          id: calleeAlias.id,
          username: calleeAlias.username,
          fullName: calleeAlias.fullName,
          avatarUrl: calleeAlias.avatarUrl,
        },
      })
      .from(calls)
      .leftJoin(callerAlias, eq(calls.callerId, callerAlias.id))
      .leftJoin(calleeAlias, eq(calls.calleeId, calleeAlias.id))
      .where(
        and(
          eq(calls.kind, "DIRECT"),
          inArray(calls.id, [...callIds]),
          or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
          this.notHiddenForUser(userId),
        ),
      );
    return rows.map(mapRow);
  }

  async updateStatus(
    callId: string,
    expectedStatuses: CallStatus[],
    updates: UpdateCallStatusInput,
  ): Promise<CallWithUsers | null> {
    const updated = await this.db.transaction(async (tx) => {
      if (!(await lockDirectCallWrite(tx, callId, updates.status === CALL_STATUS.ACCEPTED))) return;
      const [row] = await tx
        .update(calls)
        .set({
          status: updates.status,
          ...(updates.answeredAt !== undefined && { answeredAt: updates.answeredAt }),
          ...(updates.endedAt !== undefined && { endedAt: updates.endedAt }),
          ...(updates.endReason !== undefined && { endReason: updates.endReason }),
        })
        .where(
          and(
            eq(calls.kind, "DIRECT"),
            eq(calls.id, callId),
            inArray(calls.status, expectedStatuses),
          ),
        )
        .returning(callColumns);
      if (row && TERMINAL_STATUSES.includes(row.status)) await this.insertCallEvents(tx, [row]);
      return row;
    });

    if (!updated) {
      return null;
    }

    return this.findById(updated.id);
  }

  async findCallsByConversation(
    conversationId: string,
    userId: string,
    limit = DEFAULT_CALL_PAGE_SIZE,
    cursor?: string,
  ): Promise<CursorPage<CallWithUsers>> {
    const queryLimit = Math.min(Math.max(limit, 1), MAX_CALL_PAGE_SIZE);
    const conditions = [
      eq(calls.kind, "DIRECT"),
      eq(calls.conversationId, conversationId),
      this.notHiddenForUser(userId),
    ];

    if (cursor) {
      const cursorStartedAt = sql`(SELECT c.started_at FROM calls c WHERE c.id = ${cursor})`;
      conditions.push(
        or(
          lt(calls.startedAt, cursorStartedAt),
          and(eq(calls.startedAt, cursorStartedAt), lt(calls.id, cursor)),
        )!,
      );
    }

    const rows = await this.db
      .select({
        call: callColumns,
        caller: {
          id: callerAlias.id,
          username: callerAlias.username,
          fullName: callerAlias.fullName,
          avatarUrl: callerAlias.avatarUrl,
        },
        callee: {
          id: calleeAlias.id,
          username: calleeAlias.username,
          fullName: calleeAlias.fullName,
          avatarUrl: calleeAlias.avatarUrl,
        },
      })
      .from(calls)
      .leftJoin(callerAlias, eq(calls.callerId, callerAlias.id))
      .leftJoin(calleeAlias, eq(calls.calleeId, calleeAlias.id))
      .where(and(...conditions))
      .orderBy(desc(calls.startedAt), desc(calls.id))
      .limit(queryLimit + 1);

    const mapped = rows.map(mapRow);
    return toCursorPage(mapped, queryLimit, (item) => item.id);
  }

  async findCallsByUser(
    userId: string,
    limit = DEFAULT_CALL_PAGE_SIZE,
    cursor?: string,
  ): Promise<CursorPage<CallWithUsers>> {
    const queryLimit = Math.min(Math.max(limit, 1), MAX_CALL_PAGE_SIZE);
    const conditions = [
      eq(calls.kind, "DIRECT"),
      or(eq(calls.callerId, userId), eq(calls.calleeId, userId))!,
      this.notHiddenForUser(userId),
    ];

    if (cursor) {
      const cursorStartedAt = sql`(SELECT c.started_at FROM calls c WHERE c.id = ${cursor})`;
      conditions.push(
        or(
          lt(calls.startedAt, cursorStartedAt),
          and(eq(calls.startedAt, cursorStartedAt), lt(calls.id, cursor)),
        )!,
      );
    }

    const rows = await this.db
      .select({
        call: callColumns,
        caller: {
          id: callerAlias.id,
          username: callerAlias.username,
          fullName: callerAlias.fullName,
          avatarUrl: callerAlias.avatarUrl,
        },
        callee: {
          id: calleeAlias.id,
          username: calleeAlias.username,
          fullName: calleeAlias.fullName,
          avatarUrl: calleeAlias.avatarUrl,
        },
      })
      .from(calls)
      .leftJoin(callerAlias, eq(calls.callerId, callerAlias.id))
      .leftJoin(calleeAlias, eq(calls.calleeId, calleeAlias.id))
      .where(and(...conditions))
      .orderBy(desc(calls.startedAt), desc(calls.id))
      .limit(queryLimit + 1);

    const mapped = rows.map(mapRow);
    return toCursorPage(mapped, queryLimit, (item) => item.id);
  }

  async cleanupStaleCalls(
    thresholdDate = new Date(Date.now() - CALL_RING_LOCK_TTL_SECONDS * 1000),
  ): Promise<Array<CallWithUsers>> {
    const activeThreshold = new Date(Date.now() - CALL_ACTIVE_LOCK_TTL_SECONDS * 1000);
    const acceptedAt = sql`coalesce(${calls.answeredAt}, ${calls.startedAt})`;

    return this.db.transaction(async (tx) => {
      const targetIds = await lockStaleDirectCallTargets(tx, thresholdDate, activeThreshold);
      if (!targetIds.length) return [];
      const staleRingingRows = await tx
        .update(calls)
        .set({
          status: CALL_STATUS.MISSED,
          endedAt: new Date(),
          endReason: CALL_END_REASON.MISSED_TIMEOUT,
        })
        .where(
          and(
            eq(calls.kind, "DIRECT"),
            inArray(calls.id, targetIds),
            inArray(calls.status, [CALL_STATUS.INITIATED, CALL_STATUS.RINGING]),
            lt(calls.startedAt, thresholdDate),
          ),
        )
        .returning(callColumns);

      const staleAcceptedRows = await tx
        .update(calls)
        .set({
          status: CALL_STATUS.COMPLETED,
          endedAt: sql`${acceptedAt} + (${CALL_ACTIVE_LOCK_TTL_SECONDS} * interval '1 second')`,
          endReason: CALL_END_REASON.MAX_DURATION,
        })
        .where(
          and(
            eq(calls.kind, "DIRECT"),
            inArray(calls.id, targetIds),
            eq(calls.status, CALL_STATUS.ACCEPTED),
            lte(acceptedAt, activeThreshold),
          ),
        )
        .returning(callColumns);

      const terminalCalls = [...staleRingingRows, ...staleAcceptedRows];
      await this.insertCallEvents(tx, terminalCalls);
      return terminalCalls.map((call) => mapRow({ call, caller: null, callee: null }));
    });
  }
}
