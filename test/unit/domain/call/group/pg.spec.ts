import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { DrizzleDb } from "../../../../../src/configs/database.js";
import {
  CALL_DISCONNECT_GRACE_MS,
  CALL_CLEANUP_BATCH_SIZE,
  CALL_CLEANUP_LEASE_MS,
  GROUP_CALL_CLEANUP_RETRY_MS,
} from "../../../../../src/domain/call/constants.js";
import { callCleanupJobs } from "../../../../../src/domain/call/schema.js";
import { reduceGroupCall } from "../../../../../src/domain/call/group/lifecycle.js";
import { GroupCallPgRepository } from "../../../../../src/domain/call/group/pg.js";
import { SystemError } from "../../../../../src/utils/errors/system.js";
import { BusinessError } from "../../../../../src/utils/errors/business.js";
import { callData, joinedData, ids } from "./fixtures.js";

interface Query extends Promise<unknown[]> {
  from(table: unknown): Query;
  where(condition: SQL): Query;
  innerJoin(...args: unknown[]): Query;
  leftJoin(...args: unknown[]): Query;
  orderBy(...args: unknown[]): Query;
  limit(...args: unknown[]): Query;
  for(...args: unknown[]): Query;
}

function boundary(selectRows: unknown[][] = []) {
  const conditions: SQL[] = [];
  const locks: string[] = [];
  const select = vi.fn(() => {
    const result = Promise.resolve(selectRows.shift() ?? []) as Query;
    let table: unknown;
    result.from = (value) => {
      table = value;
      return result;
    };
    result.where = (condition) => {
      conditions.push(condition);
      return result;
    };
    result.innerJoin = result.leftJoin = result.orderBy = result.limit = () => result;
    result.for = () => {
      locks.push(getTableName(table as PgTable));
      return result;
    };
    return result;
  });
  const returning = vi.fn().mockResolvedValue([callData().call]);
  const insertResult = { rowCount: 1, returning };
  const insertValues = vi.fn((_values: unknown) => ({
    ...insertResult,
    onConflictDoNothing: vi.fn(() => insertResult),
  }));
  const insert = vi.fn(() => ({
    values: insertValues,
    select: vi.fn(() => ({ onConflictDoNothing: vi.fn(() => ({ rowCount: 1 })) })),
  }));
  const updateReturning = vi.fn().mockResolvedValue([]);
  const updateSet = vi.fn((_values: Record<string, unknown>) => ({
    where: vi.fn((condition: SQL) => {
      conditions.push(condition);
      return { rowCount: 1, returning: updateReturning };
    }),
  }));
  const update = vi.fn(() => ({ set: updateSet }));
  const execute = vi.fn(async (_query: SQL): Promise<{ rows: unknown[] }> => ({ rows: [] }));
  const deleteRows = vi.fn(() => ({
    where: vi.fn((condition: SQL) => {
      conditions.push(condition);
      return Promise.resolve({ rowCount: 1 });
    }),
  }));
  const tx = { select, insert, update, execute, delete: deleteRows };
  const transaction = vi.fn(async (action: (value: typeof tx) => Promise<unknown>) => action(tx));
  return {
    db: { ...tx, transaction } as unknown as DrizzleDb,
    select,
    insert,
    insertValues,
    deleteRows,
    returning,
    execute,
    update,
    updateReturning,
    updateSet,
    transaction,
    conditions,
    locks,
  };
}

function readRows(data = callData()) {
  return [
    [{ call: data.call, caller: data.caller, messageId: data.placeholderMessageId }],
    data.participants.map((member) => ({
      participant: member,
      user: member.user,
      membership: member.membership,
      joinedCount: data.joinedCount,
      hiddenForUser: null,
    })),
    data.cardUserIds.map((userId) => ({ callId: data.call.id, userId })),
  ];
}

describe("GroupCallPgRepository", () => {
  it("creates the snapshot and single card in one conversation-locked transaction", async () => {
    const data = callData();
    const io = boundary([
      [{ id: ids.conversation }],
      data.participants.map((member) => ({ userId: member.userId })),
      [],
      ...readRows(data),
    ]);
    const result = await new GroupCallPgRepository(io.db).start({
      id: ids.call,
      conversationId: ids.conversation,
      callerId: ids.caller,
      attemptId: ids.attempt,
      media: "VOICE",
      now: data.call.startedAt,
      ownerInstanceId: ids.outsider,
    });
    expect(result.call.id).toBe(ids.call);
    expect(result.joinedCount).toBe(0);
    expect(io.transaction).toHaveBeenCalledOnce();
    expect(io.locks).toEqual(["conversations"]);
    expect(io.insert).toHaveBeenCalledTimes(3);
    expect(io.execute).toHaveBeenCalledOnce();
  });

  it.each([
    { rows: [[]], code: "CONVERSATION_NOT_FOUND" },
    { rows: [[{ id: ids.conversation }], [{ userId: ids.member }]], code: "NOT_PARTICIPANT" },
    { rows: [[{ id: ids.conversation }], [{ userId: ids.caller }]], code: "BAD_REQUEST" },
  ])("rejects invalid start with $code without inserting data", async ({ rows, code }) => {
    const io = boundary(rows);
    await expect(
      new GroupCallPgRepository(io.db).start({
        id: ids.call,
        conversationId: ids.conversation,
        callerId: ids.caller,
        attemptId: ids.attempt,
        media: "VOICE",
        now: new Date(),
        ownerInstanceId: ids.outsider,
      }),
    ).rejects.toMatchObject(new BusinessError(code as "BAD_REQUEST"));
    expect(io.insert).not.toHaveBeenCalled();
  });

  it("reads roster, visibility and count in a repeatable-read batch", async () => {
    const io = boundary(readRows());
    const result = await new GroupCallPgRepository(io.db).findByIds([ids.call]);
    expect(result[0]?.participants).toHaveLength(3);
    expect(io.select).toHaveBeenCalledTimes(3);
    expect(io.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  });

  it("returns empty relevant/open lists without loading individual rosters", async () => {
    const io = boundary();
    const repo = new GroupCallPgRepository(io.db);
    expect(await repo.findByIds([])).toEqual([]);
    expect(await repo.findRelevant(ids.caller)).toEqual([]);
    expect(await repo.findOrphaned()).toEqual([]);
    expect(io.select).toHaveBeenCalledTimes(2);
  });

  it("checks shared busy state for direct and group in one query", async () => {
    const io = boundary([[{ id: ids.call }]]);
    const repo = new GroupCallPgRepository(io.db);
    expect(await repo.hasBusyUsers([ids.caller])).toBe(true);
    const sql = new PgDialect().sqlToQuery(io.conditions[0]!).sql;
    expect(sql).toContain("call_participants");
    expect(sql).toContain("coalesce");
    expect(await repo.hasBusyUsers([])).toBe(false);
    expect(io.select).toHaveBeenCalledOnce();
  });

  it("locks conversation, call and ordered participant rows before writing media state", async () => {
    const before = callData();
    const after = callData(before.call.startedAt);
    after.participants[0]!.state = "JOINED";
    after.participants[0]!.joinedAt = new Date();
    after.joinedCount = 1;
    const io = boundary([
      [{ conversationId: ids.conversation }],
      [],
      [],
      [],
      ...readRows(before),
      ...readRows(after),
    ]);
    const result = await new GroupCallPgRepository(io.db).mutate(
      ids.call,
      { type: "media", userId: ids.caller, attemptId: ids.attempt, state: "CONNECTED" },
      { now: new Date() },
    );
    expect(result.outcome).toBe("CHANGED");
    expect(result.after.joinedCount).toBe(1);
    expect(io.locks).toEqual(["conversations", "calls", "call_participants"]);
    expect(io.execute).toHaveBeenCalledTimes(2);
  });

  it("does not write or append timeline changes for a repeated accepted attempt", async () => {
    const data = callData();
    const io = boundary([
      [{ conversationId: ids.conversation }],
      [],
      [],
      [],
      ...readRows(data),
      [],
    ]);
    const result = await new GroupCallPgRepository(io.db).mutate(
      ids.call,
      { type: "join", userId: ids.caller, attemptId: ids.attempt, previousAttemptId: null },
      { now: new Date() },
    );
    expect(result.outcome).toBe("UNCHANGED");
    expect(io.execute).not.toHaveBeenCalled();
  });

  it.each(["RECONNECTING", "CONNECTED"] as const)(
    "writes the reconnect deadline together with media state for %s",
    async (state) => {
      const now = new Date();
      const before = joinedData(now);
      const after = joinedData(now);
      const deadline = new Date(now.getTime() + 15_000);
      if (state === "CONNECTED") {
        before.participants[0]!.state = "RECONNECTING";
        before.participants[0]!.reconnectExpiresAt = deadline;
      } else {
        after.participants[0]!.state = "RECONNECTING";
        after.participants[0]!.reconnectExpiresAt = deadline;
      }
      const io = boundary([
        [{ conversationId: ids.conversation }],
        [],
        [],
        [],
        ...readRows(before),
        ...readRows(after),
      ]);
      const result = await new GroupCallPgRepository(io.db).mutate(
        ids.call,
        { type: "media", userId: ids.caller, attemptId: ids.attempt, state },
        { now },
      );
      expect(result.after.participants[0]!.reconnectExpiresAt).toEqual(
        state === "CONNECTED" ? null : deadline,
      );
      const write = new PgDialect().sqlToQuery(io.execute.mock.calls[0]![0]);
      expect(write.sql).toContain("state = patch.state");
      expect(write.sql).toContain("reconnect_expires_at = patch.reconnect_expires_at");
      expect(write.params.at(-2)).toEqual(state === "CONNECTED" ? null : deadline);
      expect(io.transaction).toHaveBeenCalledOnce();
    },
  );

  it("paginates the combined calls table before hydrating any group roster", async () => {
    const data = callData();
    const io = boundary([[{ call: data.call, caller: data.caller, callee: null }]]);
    const result = await new GroupCallPgRepository(io.db).history(
      ids.caller,
      10,
      ids.message,
      ids.conversation,
    );
    expect(result.items).toHaveLength(1);
    expect(io.select).toHaveBeenCalledOnce();
    const sql = new PgDialect().sqlToQuery(io.conditions[0]!).sql;
    expect(sql).toContain("EXISTS");
    expect(sql).toContain("call_history_hidden_for_users");
    expect(sql).toContain("ROW(");
  });

  it("renews only live leases owned by this instance and adopts only unowned legacy calls", async () => {
    const io = boundary();
    io.updateReturning.mockResolvedValue([{ id: ids.call }]);
    expect(await new GroupCallPgRepository(io.db).renewLeases(ids.outsider)).toEqual([ids.call]);
    const query = new PgDialect().sqlToQuery(io.conditions[0]!);
    expect(query.sql).toContain('"calls"."kind"');
    expect(query.sql).toContain('"calls"."owner_instance_id" =');
    expect(query.sql).toContain('"calls"."lease_expires_at" > clock_timestamp()');
    expect(query.sql).toContain('"calls"."owner_instance_id" is null');
    expect(query.sql).toContain('"calls"."lease_expires_at" is null');
    expect(query.params).toContain(ids.outsider);
    expect(io.update).toHaveBeenCalledOnce();
  });

  it("backfills only missing deadlines of reconnecting participants in open group calls in one database update", async () => {
    const query = vi.fn(async (_config: { text: string }, _params: unknown[]) => ({ rows: [] }));
    const db = drizzle({ client: { query } as unknown as Pool }) as DrizzleDb;
    await new GroupCallPgRepository(db).backfillReconnectDeadlines();
    expect(query).toHaveBeenCalledOnce();
    const [config, params] = query.mock.calls[0]!;
    expect(config.text).toContain('update "call_participants" set "reconnect_expires_at"');
    expect(config.text).toContain("clock_timestamp()");
    expect(config.text).toContain('"call_participants"."state" =');
    expect(config.text).toContain('"call_participants"."reconnect_expires_at" is null');
    expect(config.text).toContain('"call_participants"."call_id" in (select "id" from "calls"');
    expect(params).toEqual([
      CALL_DISCONNECT_GRACE_MS,
      "RECONNECTING",
      "GROUP",
      "GROUP_INIT",
      "GROUP_ACTIVE",
    ]);
  });

  it("preserves a failed backfill's database error and cause", async () => {
    const io = boundary();
    const cause = new Error("database unavailable");
    io.updateSet.mockImplementation(() => {
      throw cause;
    });
    await expect(new GroupCallPgRepository(io.db).backfillReconnectDeadlines()).rejects.toEqual(
      new SystemError("database", "Group call database operation failed", { cause }),
    );
  });

  it.each(["leave", "end"] as const)(
    "persists %s cleanup targets in the state transaction",
    async (type) => {
      const before = joinedData();
      const now = new Date();
      const command =
        type === "leave"
          ? ({
              type,
              userId: ids.caller,
              attemptId: ids.attempt,
              reason: "USER_LEAVE",
            } as const)
          : ({ type, userId: ids.caller, mode: "end" } as const);
      const after = { ...before, ...reduceGroupCall(before, command, { now }) };
      const io = boundary([
        [{ conversationId: ids.conversation }],
        [],
        [],
        [],
        ...readRows(before),
        ...readRows(after),
      ]);
      await new GroupCallPgRepository(io.db).mutate(ids.call, command, { now });
      expect(io.transaction).toHaveBeenCalledOnce();
      expect(io.insert).toHaveBeenCalledExactlyOnceWith(callCleanupJobs);
      const targets = io.insertValues.mock.calls[0]![0];
      expect(targets).toEqual(
        expect.arrayContaining([
          {
            callKind: "GROUP",
            callId: ids.call,
            userId: ids.caller,
            joinAttemptId: ids.attempt,
            operation: "RELEASE_LOCK",
          },
        ]),
      );
      if (type === "leave") expect(targets).toHaveLength(2);
      else {
        expect(targets).toHaveLength(4);
        expect(targets).toContainEqual({
          callKind: "GROUP",
          callId: ids.call,
          operation: "DELETE_ROOM",
        });
      }
    },
  );

  it("claims a bounded due batch with skip-locked leases using the database clock", async () => {
    const io = boundary();
    io.execute.mockResolvedValueOnce({ rows: [{ id: ids.message }] });
    expect(await new GroupCallPgRepository(io.db).claimCleanupJobs(ids.attempt)).toEqual([
      { id: ids.message },
    ]);
    const query = new PgDialect().sqlToQuery(io.execute.mock.calls[0]![0]);
    expect(query.sql).toContain("call_kind = 'GROUP'");
    expect(query.sql).toContain("next_attempt_at <=");
    expect(query.sql).toContain("lease_expires_at IS NULL OR lease_expires_at <=");
    expect(query.sql).toContain("FOR UPDATE SKIP LOCKED LIMIT");
    expect(query.sql).toContain("RETURNING job.id");
    expect(query.params).toEqual([CALL_CLEANUP_BATCH_SIZE, ids.attempt, CALL_CLEANUP_LEASE_MS]);
  });

  it("lets an explicit retry claim that call's queued jobs immediately while respecting active leases", async () => {
    const io = boundary();
    await new GroupCallPgRepository(io.db).claimCleanupJobs(ids.attempt, ids.call);
    const query = new PgDialect().sqlToQuery(io.execute.mock.calls[0]![0]);
    expect(query.sql).toContain("call_id =");
    expect(query.sql).not.toContain("next_attempt_at <=");
    expect(query.sql).toContain("lease_expires_at IS NULL OR lease_expires_at <=");
    expect(query.params).toContain(ids.call);
  });

  it("acknowledges only jobs with the matching claim and persists failed jobs for retry", async () => {
    const io = boundary();
    await new GroupCallPgRepository(io.db).settleCleanupJobs(
      ids.attempt,
      [ids.message],
      [ids.call],
    );
    expect(io.deleteRows).toHaveBeenCalledExactlyOnceWith(callCleanupJobs);
    expect(io.update).toHaveBeenCalledExactlyOnceWith(callCleanupJobs);
    for (const condition of io.conditions) {
      const query = new PgDialect().sqlToQuery(condition);
      expect(query.sql).toContain('"call_cleanup_jobs"."lease_token" =');
      expect(query.params).toContain(ids.attempt);
      expect(query.params).toContain("GROUP");
    }
    const values = io.updateSet.mock.calls[0]![0];
    expect(values).toMatchObject({ leaseToken: null, leaseExpiresAt: null });
    const update = new PgDialect().sqlToQuery(values.nextAttemptAt as SQL);
    expect(update.params).toEqual([GROUP_CALL_CLEANUP_RETRY_MS]);
    const calls = io.deleteRows.mock.calls.length + io.update.mock.calls.length;
    await new GroupCallPgRepository(io.db).settleCleanupJobs(ids.attempt, [], []);
    expect(io.deleteRows.mock.calls.length + io.update.mock.calls.length).toBe(calls);
  });

  it("selects orphan candidates only after the database lease and protection period expire", async () => {
    const io = boundary();
    expect(await new GroupCallPgRepository(io.db).findOrphaned()).toEqual([]);
    const query = new PgDialect().sqlToQuery(io.conditions[0]!);
    expect(query.sql).toContain('"calls"."owner_instance_id" IS NOT NULL');
    expect(query.sql).toContain("<= clock_timestamp()");
  });

  it.each([
    { command: "failure", owner: ids.outsider, valid: true, orphaned: false },
    { command: "timer", owner: ids.member, valid: true, orphaned: false },
    { command: "timer", owner: ids.outsider, valid: false, orphaned: false },
  ])(
    "rechecks the lease under the call lock before $command writes",
    async ({ command, owner, valid, orphaned }) => {
      const data = joinedData();
      const io = boundary([
        [{ conversationId: ids.conversation }],
        [],
        [{ id: ids.call, ownerInstanceId: owner, leaseValid: valid, orphaned }],
        [],
        ...readRows(data),
      ]);
      const result = await new GroupCallPgRepository(io.db).mutate(
        ids.call,
        command === "failure" ? { type: "failure" } : { type: "expire", phase: "ring" },
        { now: new Date(), ...(command === "timer" ? { ownerInstanceId: ids.outsider } : {}) },
      );
      expect(result.outcome).toBe("UNCHANGED");
      expect(io.execute).not.toHaveBeenCalled();
      expect(io.locks).toEqual(["conversations", "calls", "call_participants"]);
    },
  );

  it("hides individual or all terminal group history with conflict-safe inserts", async () => {
    const io = boundary();
    const repo = new GroupCallPgRepository(io.db);
    expect(await repo.hide(ids.call, ids.caller)).toBe(true);
    expect(await repo.hideAll(ids.caller)).toBe(true);
    expect(io.insert).toHaveBeenCalledTimes(2);
  });

  it("preserves typed business errors and wraps database failures with their cause", async () => {
    const io = boundary();
    const repo = new GroupCallPgRepository(io.db);
    const cause = new Error("database unavailable");
    io.transaction.mockRejectedValue(cause);
    await expect(repo.findOrphaned()).rejects.toMatchObject(
      new SystemError("database", "Group call database operation failed", { cause }),
    );
  });
});
