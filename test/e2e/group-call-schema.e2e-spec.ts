import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import type { DrizzleDb } from "../../src/configs/database.js";
import * as schema from "../../src/configs/schema.js";
import { CallPgRepository } from "../../src/domain/call/pg.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { messages } from "../../src/domain/message/schema.js";
import { callParticipants, calls, type NewCall } from "../../src/domain/call/schema.js";
import { conversations } from "../../src/domain/conversation/schema.js";
import { users } from "../../src/domain/user/schema.js";

// Opt in only with a migrated local test database; never use the app's DATABASE_URL.
const testUrl = process.env["GROUP_CALL_E2E_DATABASE_URL"];
const localTestDatabase = testUrl
  ? (() => {
      const url = new URL(testUrl);
      return ["127.0.0.1", "localhost"].includes(url.hostname) && /test/i.test(url.pathname);
    })()
  : false;

describe.skipIf(!localTestDatabase)("Group call database constraints", () => {
  let pool: Pool;
  let db: DrizzleDb;
  const callerId = uuidv7();
  const memberId = uuidv7();
  let groupId: string;
  let directId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl });
    db = drizzle(pool, { schema });
    await db.insert(users).values(
      [callerId, memberId].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `gc_${id.slice(-12)}`,
        fullName: "Group call schema test",
      })),
    );
  });

  beforeEach(async () => {
    groupId = uuidv7();
    directId = uuidv7();
    await db.insert(conversations).values([
      { id: groupId, kind: "GROUP", creatorId: callerId, title: "Schema test" },
      { id: directId, kind: "DIRECT", directKey: `${callerId}:${memberId}:${directId}` },
    ]);
  });

  afterEach(async () => {
    await db.delete(conversations).where(inArray(conversations.id, [groupId, directId]));
  });

  afterAll(async () => {
    try {
      if (db) await db.delete(users).where(inArray(users.id, [callerId, memberId]));
    } finally {
      if (pool) await pool.end();
    }
  });

  function insertCall(overrides: Partial<NewCall> = {}) {
    return db
      .insert(calls)
      .values({
        id: uuidv7(),
        conversationId: groupId,
        callerId,
        kind: "GROUP",
        status: "GROUP_INIT",
        media: "VOICE",
        ...overrides,
      })
      .returning();
  }

  it("keeps direct inserts compatible and never creates participant rows for them", async () => {
    const [call] = await db
      .insert(calls)
      .values({
        id: uuidv7(),
        conversationId: directId,
        callerId,
        calleeId: memberId,
        media: "VIDEO",
      })
      .returning();
    expect(call).toMatchObject({
      kind: "DIRECT",
      status: "INITIATED",
      calleeId: memberId,
      durationSecs: 0,
    });
    expect(
      await db.select().from(callParticipants).where(eq(callParticipants.callId, call.id)),
    ).toEqual([]);
    const result = await new CallPgRepository(db).findById(call.id);
    expect(result).toMatchObject({ id: call.id, callerId, calleeId: memberId });
  });

  it.each([
    { kind: "DIRECT" as const, status: "RINGING" as const, calleeId: null },
    { kind: "GROUP" as const, status: "GROUP_INIT" as const, calleeId: memberId },
  ])("rejects a $kind call with an invalid callee", async (input) => {
    await expect(insertCall(input)).rejects.toMatchObject({
      cause: { code: "23514", constraint: "calls_kind_callee_chk" },
    });
  });

  it.each([
    { kind: "DIRECT" as const, status: "GROUP_INIT" as const, calleeId: memberId },
    { kind: "DIRECT" as const, status: "GROUP_ACTIVE" as const, calleeId: memberId },
    { kind: "GROUP" as const, status: "RINGING" as const },
    { kind: "GROUP" as const, status: "ACCEPTED" as const },
    { kind: "GROUP" as const, status: "FAILED" as const },
  ])("rejects the status $status for $kind", async (input) => {
    await expect(insertCall(input)).rejects.toMatchObject({
      cause: { code: "23514", constraint: "calls_kind_status_chk" },
    });
  });

  it("preserves direct self-call prevention and the callee foreign key", async () => {
    await expect(
      insertCall({ kind: "DIRECT", calleeId: callerId, status: "RINGING" }),
    ).rejects.toMatchObject({ cause: { code: "23514", constraint: "calls_no_self_chk" } });
    await expect(
      insertCall({ kind: "DIRECT", calleeId: uuidv7(), status: "RINGING" }),
    ).rejects.toMatchObject({
      cause: { code: "23503", constraint: "calls_callee_id_users_id_fk" },
    });
  });

  it("permits exactly one concurrent open group call and allows another after completion", async () => {
    const results = await Promise.allSettled([
      insertCall(),
      insertCall({ status: "GROUP_ACTIVE" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: { cause: { code: "23505", constraint: "calls_group_open_uq" } },
    });
    await db
      .update(calls)
      .set({ status: "COMPLETED", endedAt: new Date() })
      .where(eq(calls.conversationId, groupId));
    await expect(insertCall()).resolves.toHaveLength(1);
  });

  it("allows multiple terminal group calls and direct calls without reserving the group slot", async () => {
    await insertCall({ status: "COMPLETED" });
    await insertCall({ status: "COMPLETED" });
    await insertCall({ kind: "DIRECT", calleeId: memberId, status: "RINGING" });
    await insertCall({ kind: "DIRECT", calleeId: memberId, status: "RINGING" });
    await expect(insertCall()).resolves.toHaveLength(1);
  });

  it("allows only one host per call under concurrent participant inserts", async () => {
    const [call] = await insertCall();
    const results = await Promise.allSettled(
      [callerId, memberId].map((userId) =>
        db.insert(callParticipants).values({ callId: call.id, userId, isHost: true }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { cause: { code: "23505", constraint: "call_one_host" } },
    });
  });

  it("permits null attempts while rejecting duplicate invitation rows and reused attempts", async () => {
    const [call] = await insertCall();
    await db
      .insert(callParticipants)
      .values([callerId, memberId].map((userId) => ({ callId: call.id, userId })));
    const roster = await db
      .select()
      .from(callParticipants)
      .where(eq(callParticipants.callId, call.id));
    expect(roster).toHaveLength(2);
    expect(
      roster.every(
        (member) => member.state === "INVITED" && member.joinAttemptId === null && !member.isHost,
      ),
    ).toBe(true);
    await expect(
      db.insert(callParticipants).values({ callId: call.id, userId: callerId }),
    ).rejects.toMatchObject({
      cause: { code: "23505", constraint: "call_participants_call_id_user_id_pk" },
    });
    const attempt = uuidv7();
    await db
      .update(callParticipants)
      .set({ joinAttemptId: attempt })
      .where(eq(callParticipants.userId, callerId));
    await expect(
      db
        .update(callParticipants)
        .set({ joinAttemptId: attempt })
        .where(eq(callParticipants.userId, memberId)),
    ).rejects.toMatchObject({
      cause: { code: "23505", constraint: "call_participants_join_attempt_uq" },
    });
    const [otherCall] = await insertCall({ status: "COMPLETED" });
    await expect(
      db
        .insert(callParticipants)
        .values({ callId: otherCall.id, userId: callerId, joinAttemptId: attempt }),
    ).rejects.toMatchObject({
      cause: { code: "23505", constraint: "call_participants_join_attempt_uq" },
    });
  });

  it("keeps generated duration zero before activation and calculates it after activation", async () => {
    const endedAt = new Date("2026-12-08T10:01:00Z");
    const [neverActive] = await insertCall({
      status: "COMPLETED",
      endedAt,
      endReason: "NO_ANSWER_TIMEOUT",
    });
    const [active] = await insertCall({
      status: "COMPLETED",
      answeredAt: new Date("2026-12-08T10:00:05Z"),
      endedAt,
      endReason: "HOST_ENDED",
    });
    expect(neverActive.durationSecs).toBe(0);
    expect(active.durationSecs).toBe(55);
  });

  it("does not expose or terminate group calls through the direct repository", async () => {
    const [call] = await insertCall();
    const repo = new CallPgRepository(db);
    expect(await repo.findById(call.id)).toBeNull();
    expect(await repo.findActiveCallForUser(callerId)).toBeNull();
    expect((await repo.findCallsByConversation(groupId, callerId, 10)).items).toEqual([]);
    expect((await repo.findCallsByUser(callerId, 10)).items).toEqual([]);
    await db.update(calls).set({ status: "COMPLETED" }).where(eq(calls.id, call.id));
    expect(await repo.updateStatus(call.id, ["COMPLETED"], { status: "COMPLETED" })).toBeNull();
    expect(await repo.hideAllHistoryForUser(callerId)).toBe(false);
  });

  it("hydrates group call markers with projected kind, joined count and current host", async () => {
    const [call] = await insertCall({ status: "GROUP_ACTIVE" });
    const messageId = uuidv7();
    await db.insert(messages).values({
      id: messageId,
      conversationId: groupId,
      senderId: callerId,
      kind: "CALL",
      callId: call.id,
    });
    await db.insert(callParticipants).values([
      { callId: call.id, userId: callerId, state: "JOINED", isHost: true, joinAttemptId: uuidv7() },
      { callId: call.id, userId: memberId, state: "JOINED", joinAttemptId: uuidv7() },
    ]);
    const repo = new MessagePgRepository(db);
    const marker = await repo.findById(messageId);
    expect(marker?.call).toMatchObject({
      id: call.id,
      kind: "GROUP",
      status: "GROUP_ACTIVE",
      calleeId: null,
      joinedCount: 2,
      hostUserId: callerId,
    });
    expect(marker?.call).not.toHaveProperty("ownerInstanceId");
    expect(marker?.call).not.toHaveProperty("leaseExpiresAt");

    await db
      .update(callParticipants)
      .set({ state: "LEFT", isHost: false })
      .where(eq(callParticipants.userId, callerId));
    await db
      .update(callParticipants)
      .set({ isHost: true })
      .where(eq(callParticipants.userId, memberId));
    expect((await repo.findById(messageId))?.call).toMatchObject({
      kind: "GROUP",
      joinedCount: 1,
      hostUserId: memberId,
    });
  });

  it("cascades participant deletion when a call or participant user is deleted", async () => {
    const temporaryUserId = uuidv7();
    const [call] = await insertCall();
    await db.insert(users).values({
      id: temporaryUserId,
      email: `${temporaryUserId}@example.test`,
      username: `gc_${temporaryUserId.slice(-12)}`,
      fullName: "Temporary participant",
    });
    try {
      await db.insert(callParticipants).values([
        { callId: call.id, userId: callerId },
        { callId: call.id, userId: temporaryUserId },
      ]);
      await db.delete(users).where(eq(users.id, temporaryUserId));
      expect(
        await db.select().from(callParticipants).where(eq(callParticipants.callId, call.id)),
      ).toHaveLength(1);
      await db.delete(calls).where(eq(calls.id, call.id));
      expect(
        await db.select().from(callParticipants).where(eq(callParticipants.callId, call.id)),
      ).toEqual([]);
    } finally {
      await db.delete(users).where(eq(users.id, temporaryUserId));
    }
  });
});
