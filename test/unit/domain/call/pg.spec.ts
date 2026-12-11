vi.mock("../../../../src/domain/friend/policy.pg.js", () => ({
  lockDirectContact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../../src/domain/message/write-locks.pg.js", () => ({
  lockConversationForWrite: vi.fn().mockResolvedValue({ id: "conversation" }),
}));
vi.mock("../../../../src/domain/call/contact-terminal.pg.js", async (load) => ({
  ...(await load<typeof import("../../../../src/domain/call/contact-terminal.pg.js")>()),
  lockDirectCallWrite: vi.fn().mockResolvedValue({}),
  lockStaleDirectCallTargets: vi.fn().mockResolvedValue(["0193a2b1-0000-7000-8000-000000000020"]),
}));
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { DrizzleDb } from "../../../../src/configs/database.js";
import { CALL_ACTIVE_LOCK_TTL_SECONDS } from "../../../../src/domain/call/constants.js";
import { CallPgRepository } from "../../../../src/domain/call/pg.js";
import { SystemError } from "../../../../src/utils/errors/system.js";
import type { Call } from "../../../../src/domain/call/schema.js";

function makeWhereResult(rows: unknown[] = []) {
  const limitMock = vi.fn().mockResolvedValue(rows);
  const orderByMock = vi.fn(() => ({ limit: limitMock }));
  return Object.assign(Promise.resolve(rows), {
    orderBy: orderByMock,
    limit: limitMock,
  });
}

function makeDb() {
  const whereMock = vi.fn((_condition: SQL) => makeWhereResult([]));
  const leftJoinMock2 = vi.fn(() => ({ where: whereMock }));
  const leftJoinMock1 = vi.fn(() => ({ leftJoin: leftJoinMock2 }));
  const innerJoinMock = vi.fn(() => ({ where: whereMock }));
  const fromMock = vi.fn(() => ({
    leftJoin: leftJoinMock1,
    innerJoin: innerJoinMock,
    where: whereMock,
  }));
  const selectMock = vi.fn(() => ({ from: fromMock }));

  const updateReturningMock = vi.fn().mockResolvedValue([]);
  const updateWhereMock = vi.fn((_condition: SQL) => ({ returning: updateReturningMock }));
  const updateSetMock = vi.fn((_values: Record<string, unknown>) => ({
    where: updateWhereMock,
  }));
  const updateMock = vi.fn(() => ({ set: updateSetMock }));

  const insertReturningMock = vi.fn().mockResolvedValue([]);
  const insertConflictMock = vi.fn(() => ({ returning: insertReturningMock }));
  const insertValuesMock = vi.fn(() => ({
    returning: insertReturningMock,
    onConflictDoNothing: insertConflictMock,
  }));
  const insertSelectMock = vi.fn(() => ({ onConflictDoNothing: insertConflictMock }));
  const insertMock = vi.fn(() => ({ values: insertValuesMock, select: insertSelectMock }));

  const dbFields = {
    select: selectMock,
    insert: insertMock,
    update: updateMock,
  };
  const transactionMock = vi.fn((callback: (tx: DrizzleDb) => Promise<unknown>) =>
    callback(db as DrizzleDb),
  );
  const db = {
    ...dbFields,
    transaction: transactionMock,
  } as unknown as DrizzleDb;

  return {
    db,
    transactionMock,
    selectMock,
    fromMock,
    whereMock,
    insertMock,
    insertValuesMock,
    insertReturningMock,
    insertConflictMock,
    updateMock,
    updateSetMock,
    updateWhereMock,
    updateReturningMock,
  };
}

const render = (condition: SQL) => new PgDialect().sqlToQuery(condition);

describe("CallPgRepository", () => {
  const callerId = "0193a2b1-0000-7000-8000-000000000001";
  const calleeId = "0193a2b1-0000-7000-8000-000000000002";
  const convId = "0193a2b1-0000-7000-8000-000000000010";
  const callId = "0193a2b1-0000-7000-8000-000000000020";

  const rawCall: Call = {
    id: callId,
    kind: "DIRECT",
    conversationId: convId,
    callerId,
    calleeId,
    media: "VIDEO",
    status: "INITIATED",
    startedAt: new Date("2026-11-20T10:00:00Z"),
    answeredAt: null,
    endedAt: null,
    endReason: null,
    ownerInstanceId: null,
    leaseExpiresAt: null,
    durationSecs: 0,
  };

  const rawRow = {
    call: rawCall,
    caller: {
      id: callerId,
      username: "caller_user",
      fullName: "Caller User",
      avatarUrl: null,
    },
    callee: {
      id: calleeId,
      username: "callee_user",
      fullName: "Callee User",
      avatarUrl: null,
    },
  };

  it("findById returns mapped call with caller and callee", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));

    const repo = new CallPgRepository(db);
    const result = await repo.findById(callId);

    expect(result).toBeDefined();
    expect(result?.id).toBe(callId);
    expect(result?.caller?.username).toBe("caller_user");
    expect(result?.callee?.username).toBe("callee_user");
    const query = render(whereMock.mock.calls[0][0]);
    expect(query.sql).toContain('"calls"."kind" =');
    expect(query.params).toContain("DIRECT");
  });

  it("findById returns null when row is not found", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([]));

    const repo = new CallPgRepository(db);
    const result = await repo.findById("non-existent");

    expect(result).toBeNull();
  });

  it("loads known direct calls in one authorized batch and skips an empty batch", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));
    const repo = new CallPgRepository(db);
    expect(await repo.findByIds([callId], callerId)).toHaveLength(1);
    expect(await repo.findByIds([], callerId)).toEqual([]);
    expect(whereMock).toHaveBeenCalledOnce();
    const query = render(whereMock.mock.calls[0][0]);
    expect(query.params).toContain("DIRECT");
    expect(query.sql).toContain("call_history_hidden_for_users");
  });

  it.each([
    { kind: "GROUP", calleeId: null, status: "GROUP_INIT" },
    { kind: "DIRECT", calleeId: null, status: "RINGING" },
    { kind: "DIRECT", calleeId, status: "GROUP_ACTIVE" },
  ])(
    "rejects an invalid direct row with $kind/$status instead of returning corrupt data",
    async (overrides) => {
      const { db, whereMock } = makeDb();
      whereMock.mockReturnValueOnce(
        makeWhereResult([{ ...rawRow, call: { ...rawCall, ...overrides } }]),
      );
      await expect(new CallPgRepository(db).findById(callId)).rejects.toBeInstanceOf(SystemError);
    },
  );

  it("returns the inserted direct call when the profile lookup no longer finds it", async () => {
    const { db, insertReturningMock } = makeDb();
    insertReturningMock.mockResolvedValueOnce([rawCall]);
    const result = await new CallPgRepository(db).createCall({
      conversationId: convId,
      callerId,
      calleeId,
      media: "VIDEO",
    });
    expect(result).toMatchObject({ id: callId, calleeId, status: "INITIATED" });
  });

  it("reports a database error when inserting a direct call returns no row", async () => {
    const { db } = makeDb();
    await expect(
      new CallPgRepository(db).createCall({
        conversationId: convId,
        callerId,
        calleeId,
        media: "VIDEO",
      }),
    ).rejects.toBeInstanceOf(SystemError);
  });

  it("createCall inserts call and retrieves with users", async () => {
    const { db, insertReturningMock, whereMock } = makeDb();
    insertReturningMock.mockResolvedValueOnce([rawCall]);
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));

    const repo = new CallPgRepository(db);
    const result = await repo.createCall({
      conversationId: convId,
      callerId,
      calleeId,
      media: "VIDEO",
    });

    expect(result.id).toBe(callId);
    expect(result.caller?.id).toBe(callerId);
  });

  it("findActiveCallForUser finds active call", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));

    const repo = new CallPgRepository(db);
    const result = await repo.findActiveCallForUser(callerId);

    expect(result?.id).toBe(callId);
    // One query per side so each uses its caller/callee index.
    expect(whereMock).toHaveBeenCalledTimes(2);
    const callerQuery = render(whereMock.mock.calls[0][0]);
    const calleeQuery = render(whereMock.mock.calls[1][0]);
    expect(callerQuery.sql).toContain('"calls"."caller_id" =');
    expect(calleeQuery.sql).toContain('"calls"."callee_id" =');
    expect(callerQuery.sql).toContain('"calls"."answered_at"');
    expect(callerQuery.sql).toContain('"calls"."started_at"');
    expect(callerQuery.params).toContainEqual(expect.any(Date));
    expect(callerQuery.params).toContain("DIRECT");
    expect(calleeQuery.params).toContain("DIRECT");
  });

  it("updateStatus updates status atomically and returns updated call", async () => {
    const { db, updateReturningMock, whereMock, updateWhereMock } = makeDb();
    updateReturningMock.mockResolvedValueOnce([{ ...rawCall, status: "ACCEPTED" }]);
    whereMock.mockReturnValueOnce(
      makeWhereResult([
        {
          ...rawRow,
          call: { ...rawCall, status: "ACCEPTED" },
        },
      ]),
    );

    const repo = new CallPgRepository(db);
    const result = await repo.updateStatus(callId, ["INITIATED"], {
      status: "ACCEPTED",
      answeredAt: new Date(),
    });

    expect(result?.status).toBe("ACCEPTED");
    const condition = render(updateWhereMock.mock.calls[0][0]);
    expect(condition.sql).toContain('"calls"."kind" =');
    expect(condition.params).toContain("DIRECT");
  });

  it("updateStatus returns null if status condition does not match", async () => {
    const { db, updateReturningMock, insertMock } = makeDb();
    updateReturningMock.mockResolvedValueOnce([]);

    const repo = new CallPgRepository(db);
    const result = await repo.updateStatus(callId, ["ACCEPTED"], {
      status: "COMPLETED",
    });

    expect(result).toBeNull();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("writes one call marker inside the terminal status transaction without updating inbox", async () => {
    const {
      db,
      transactionMock,
      updateReturningMock,
      whereMock,
      insertMock,
      insertValuesMock,
      insertConflictMock,
      updateMock,
    } = makeDb();
    const endedAt = new Date("2026-11-20T10:01:00Z");
    updateReturningMock.mockResolvedValueOnce([{ ...rawCall, status: "COMPLETED", endedAt }]);
    whereMock.mockReturnValueOnce(
      makeWhereResult([{ ...rawRow, call: { ...rawCall, status: "COMPLETED", endedAt } }]),
    );

    const repo = new CallPgRepository(db);
    await repo.updateStatus(callId, ["ACCEPTED"], { status: "COMPLETED", endedAt });

    expect(transactionMock).toHaveBeenCalledOnce();
    expect(insertMock).toHaveBeenCalledOnce();
    expect(insertValuesMock).toHaveBeenCalledWith([
      {
        conversationId: convId,
        senderId: callerId,
        kind: "CALL",
        callId,
        createdAt: endedAt,
      },
    ]);
    expect(insertConflictMock).toHaveBeenCalledOnce();
    expect(updateMock).toHaveBeenCalledOnce();
  });

  it("findCallsByConversation paginates calls", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));

    const repo = new CallPgRepository(db);
    const page = await repo.findCallsByConversation(convId, callerId, 10);

    expect(page.items).toHaveLength(1);
    expect(page.hasMore).toBe(false);
    expect(render(whereMock.mock.calls[0][0]).params).toContain("DIRECT");
  });

  it("findCallsByUser paginates calls for user", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([rawRow]));

    const repo = new CallPgRepository(db);
    const page = await repo.findCallsByUser(callerId, 10);

    expect(page.items).toHaveLength(1);
    expect(page.hasMore).toBe(false);
    const visibility = render(whereMock.mock.calls[0][0]);
    expect(visibility.sql).toContain("call_history_hidden_for_users");
    expect(visibility.sql).not.toContain("message_hidden_for_users");
    expect(visibility.params).toContain(callerId);
    expect(visibility.params).toContain("DIRECT");
  });

  it("checks whether a participant has hidden the call in their Calls history", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([{ callId }]));
    const repo = new CallPgRepository(db);
    await expect(repo.isHiddenForUser(callId, callerId)).resolves.toBe(true);
    const visibility = render(whereMock.mock.calls[0][0]);
    expect(visibility.params).toContain(callId);
    expect(visibility.params).toContain(callerId);
  });

  it("only reads history hides when no Calls hide exists", async () => {
    const { db, whereMock } = makeDb();
    whereMock.mockReturnValueOnce(makeWhereResult([]));
    await expect(new CallPgRepository(db).isHiddenForUser(callId, callerId)).resolves.toBe(false);
    expect(whereMock).toHaveBeenCalledOnce();
  });

  it("clears only terminal direct history without reading or writing group participants", async () => {
    const { db, whereMock } = makeDb();
    await expect(new CallPgRepository(db).hideAllHistoryForUser(callerId)).resolves.toBe(false);
    const condition = render(whereMock.mock.calls[0][0]);
    expect(condition.sql).toContain('"calls"."kind" =');
    expect(condition.sql).toContain('"calls"."status" in');
    expect(condition.sql).not.toContain("call_participants");
    expect(condition.params).toContain("DIRECT");
    expect(condition.params).toContain("COMPLETED");
    expect(condition.params).not.toContain("GROUP_INIT");
  });

  it("cleanupStaleCalls closes expired ringing and accepted calls", async () => {
    const { db, updateReturningMock, updateWhereMock, updateSetMock, insertConflictMock } =
      makeDb();
    updateReturningMock
      .mockResolvedValueOnce([rawCall])
      .mockResolvedValueOnce([{ ...rawCall, status: "COMPLETED", endReason: "MAX_DURATION" }]);

    const repo = new CallPgRepository(db);
    const cleaned = await repo.cleanupStaleCalls();

    expect(cleaned).toHaveLength(2);
    expect(cleaned[0].id).toBe(callId);
    expect(insertConflictMock).toHaveBeenCalledOnce();

    const staleRingingQuery = render(updateWhereMock.mock.calls[0][0]);
    expect(staleRingingQuery.sql).toContain('"calls"."status" in');
    expect(staleRingingQuery.params).toContain("DIRECT");
    const staleAcceptedQuery = render(updateWhereMock.mock.calls[1][0]);
    expect(staleAcceptedQuery.sql).toContain('"calls"."status" =');
    expect(staleAcceptedQuery.sql).toContain(
      'coalesce("calls"."answered_at", "calls"."started_at") <=',
    );
    expect(staleAcceptedQuery.params).toContain("ACCEPTED");
    expect(staleAcceptedQuery.params).toContain("DIRECT");
    const acceptedThreshold = staleAcceptedQuery.params.find(
      (param): param is Date => param instanceof Date,
    );
    expect(acceptedThreshold).toBeDefined();
    if (!acceptedThreshold) throw new Error("Missing accepted call threshold");
    expect(
      Math.abs(Date.now() - CALL_ACTIVE_LOCK_TTL_SECONDS * 1000 - acceptedThreshold.getTime()),
    ).toBeLessThan(1000);

    expect(updateSetMock.mock.calls[1][0]).toMatchObject({
      status: "COMPLETED",
      endReason: "MAX_DURATION",
    });
    const endedAt = (updateSetMock.mock.calls[1][0] as { endedAt: SQL }).endedAt;
    expect(render(endedAt).sql).toContain("interval '1 second'");
  });
});
