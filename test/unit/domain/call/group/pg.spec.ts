import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import type { DrizzleDb } from "../../../../../src/configs/database.js";
import { GroupCallPgRepository } from "../../../../../src/domain/call/group/pg.js";
import { SystemError } from "../../../../../src/utils/errors/system.js";
import { BusinessError } from "../../../../../src/utils/errors/business.js";
import { callData, ids } from "./fixtures.js";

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
  const insert = vi.fn(() => ({
    values: vi.fn(() => ({ ...insertResult, onConflictDoNothing: vi.fn(() => insertResult) })),
    select: vi.fn(() => ({ onConflictDoNothing: vi.fn(() => ({ rowCount: 1 })) })),
  }));
  const update = vi.fn(() => ({
    set: vi.fn(() => ({ where: vi.fn().mockResolvedValue({ rowCount: 1 }) })),
  }));
  const execute = vi.fn().mockResolvedValue({ rows: [] });
  const tx = { select, insert, update, execute };
  const transaction = vi.fn(async (action: (value: typeof tx) => Promise<unknown>) => action(tx));
  return {
    db: { ...tx, transaction } as unknown as DrizzleDb,
    select,
    insert,
    returning,
    execute,
    update,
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
    expect(await repo.findOpen()).toEqual([]);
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
      { now: new Date(), graceDeadlines: new Map() },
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
      { now: new Date(), graceDeadlines: new Map() },
    );
    expect(result.outcome).toBe("UNCHANGED");
    expect(io.execute).not.toHaveBeenCalled();
  });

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
    await expect(repo.findOpen()).rejects.toMatchObject(
      new SystemError("database", "Group call database operation failed", { cause }),
    );
  });
});
