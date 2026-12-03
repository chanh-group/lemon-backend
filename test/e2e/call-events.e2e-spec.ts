import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray, sql } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import * as schema from "../../src/configs/schema.js";
import type { DrizzleDb } from "../../src/configs/database.js";
import { calls } from "../../src/domain/call/schema.js";
import { CallPgRepository } from "../../src/domain/call/pg.js";
import { backfillCallEvents } from "../../src/domain/call/backfill.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversations, conversationParticipants } from "../../src/domain/conversation/schema.js";
import { friendships } from "../../src/domain/friend/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { toMessageResponse } from "../../src/domain/message/dto/mapper.js";
import { messageReactions, messages } from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";

const testUrl = process.env["CALL_EVENTS_E2E_DATABASE_URL"];
const localTestDatabase = testUrl
  ? (() => {
      const url = new URL(testUrl);
      return ["127.0.0.1", "localhost"].includes(url.hostname) && /test/i.test(url.pathname);
    })()
  : false;

describe.skipIf(!localTestDatabase)("call timeline events on isolated PostgreSQL", () => {
  let pool: Pool;
  let db: DrizzleDb;
  let callRepo: CallPgRepository;
  let messageRepo: MessagePgRepository;
  let conversationRepo: ConversationPgRepository;
  const callerId = uuidv7();
  const calleeId = uuidv7();
  const conversationId = uuidv7();
  const olderMessageId = uuidv7();
  const callId = uuidv7();
  const joinedAt = new Date(Date.now() - 120_000);
  const oldMessageAt = new Date(Date.now() - 60_000);

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl });
    db = drizzle(pool, { schema });
    callRepo = new CallPgRepository(db);
    messageRepo = new MessagePgRepository(db);
    conversationRepo = new ConversationPgRepository(db);

    await db.insert(users).values([
      {
        id: callerId,
        email: `${callerId}@example.test`,
        username: `c_${callerId.slice(-12)}`,
        fullName: "Caller",
      },
      {
        id: calleeId,
        email: `${calleeId}@example.test`,
        username: `c_${calleeId.slice(-12)}`,
        fullName: "Callee",
      },
    ]);
    await db.insert(conversations).values({
      id: conversationId,
      kind: "DIRECT",
      directKey: [callerId, calleeId].sort().join(":"),
    });
    await db.insert(conversationParticipants).values([
      { conversationId, userId: callerId, joinedAt },
      { conversationId, userId: calleeId, joinedAt },
    ]);
    const [userLow, userHigh] = [callerId, calleeId].sort();
    await db.insert(friendships).values({
      requesterId: callerId,
      addresseeId: calleeId,
      userLow,
      userHigh,
      status: "ACCEPTED",
    });
    await db.insert(messages).values({
      id: olderMessageId,
      conversationId,
      senderId: callerId,
      kind: "TEXT",
      body: "Older message",
      createdAt: oldMessageAt,
    });
    await db
      .update(conversations)
      .set({
        lastMessageId: olderMessageId,
        lastMessageAt: oldMessageAt,
        lastMessagePreview: "Older message",
      })
      .where(eq(conversations.id, conversationId));
    await db.insert(calls).values({
      id: callId,
      conversationId,
      callerId,
      calleeId,
      media: "VIDEO",
      status: "RINGING",
    });
  });

  afterAll(async () => {
    if (db) {
      await db.delete(conversations).where(eq(conversations.id, conversationId));
      await db.delete(users).where(inArray(users.id, [callerId, calleeId]));
    }
    if (pool) await pool.end();
  });

  it("persists exactly one marker after concurrent terminal updates without moving inbox or unread", async () => {
    const endedAt = new Date();
    const result = await Promise.all([
      callRepo.updateStatus(callId, ["RINGING"], {
        status: "COMPLETED",
        answeredAt: endedAt,
        endedAt,
      }),
      callRepo.updateStatus(callId, ["RINGING"], {
        status: "COMPLETED",
        answeredAt: endedAt,
        endedAt,
      }),
    ]);
    expect(result.filter(Boolean)).toHaveLength(1);

    const markers = await db.select().from(messages).where(eq(messages.callId, callId));
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ kind: "CALL", body: null, conversationId });
    const [conversation] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    expect(conversation).toMatchObject({
      lastMessageId: olderMessageId,
      lastMessagePreview: "Older message",
    });
    expect(await conversationRepo.countUnread(conversationId, calleeId)).toBe(1);

    const timeline = await messageRepo.findTimeline(conversationId, calleeId);
    const marker = timeline.items.find((item) => item.callId === callId);
    expect(marker?.call).toMatchObject({ id: callId, media: "VIDEO", status: "COMPLETED" });
    expect(toMessageResponse(marker!)).toMatchObject({ kind: "CALL", callId });
    expect(JSON.stringify(toMessageResponse(marker!))).not.toContain("token");
  });

  it("hides the card only in Message for the participant who deleted it", async () => {
    const [marker] = await db.select().from(messages).where(eq(messages.callId, callId));
    await messageRepo.hideForUser(marker!.id, callerId);
    expect(await callRepo.isHiddenForUser(callId, callerId)).toBe(false);
    expect((await callRepo.findCallsByUser(callerId, 10)).items.map((call) => call.id)).toContain(
      callId,
    );
    expect(
      (await callRepo.findCallsByConversation(conversationId, callerId, 10)).items.map(
        (call) => call.id,
      ),
    ).toContain(callId);
    expect((await callRepo.findCallsByUser(calleeId, 10)).items).toHaveLength(1);
    expect(
      (await messageRepo.findTimeline(conversationId, callerId)).items.some(
        (item) => item.callId === callId,
      ),
    ).toBe(false);
    expect(
      (await messageRepo.findTimeline(conversationId, calleeId)).items.some(
        (item) => item.callId === callId,
      ),
    ).toBe(true);
    expect(await conversationRepo.countUnread(conversationId, calleeId)).toBe(1);
    expect(await conversationRepo.getMessageRecipientUserIds(conversationId, marker!.id)).toEqual([
      calleeId,
    ]);
  });

  it("deletes one history entry for me without removing the chat marker or the shared call", async () => {
    const privateCallId = uuidv7();
    await db.insert(calls).values({
      id: privateCallId,
      conversationId,
      callerId,
      calleeId,
      media: "VOICE",
      status: "RINGING",
    });
    const endedAt = new Date();
    await callRepo.updateStatus(privateCallId, ["RINGING"], {
      status: "COMPLETED",
      answeredAt: endedAt,
      endedAt,
    });
    await callRepo.hideHistoryForUser(privateCallId, calleeId);
    await callRepo.hideHistoryForUser(privateCallId, calleeId);
    expect(
      (await callRepo.findCallsByUser(calleeId, 10)).items.map((call) => call.id),
    ).not.toContain(privateCallId);
    expect(
      (await callRepo.findCallsByConversation(conversationId, calleeId, 10)).items.map(
        (call) => call.id,
      ),
    ).not.toContain(privateCallId);
    expect((await callRepo.findCallsByUser(callerId, 10)).items.map((call) => call.id)).toContain(
      privateCallId,
    );
    expect(
      (await messageRepo.findTimeline(conversationId, calleeId)).items.some(
        (item) => item.callId === privateCallId,
      ),
    ).toBe(true);
    expect(await callRepo.findById(privateCallId)).not.toBeNull();
    const [marker] = await db.select().from(messages).where(eq(messages.callId, privateCallId));
    const result = await messageRepo.reactMessage(calleeId, marker!.id, "❤️");
    expect(result.reactions).toEqual([{ emoji: "❤️", count: 1, userIds: [calleeId] }]);
    const visible = (await messageRepo.findTimeline(conversationId, callerId)).items.find(
      (item) => item.id === marker!.id,
    );
    expect(toMessageResponse(visible!).reactions).toEqual(result.reactions);
    await expect(messageRepo.reactMessage(calleeId, marker!.id, "❤️")).resolves.toMatchObject({
      reactions: [],
    });
    await messageRepo.hideForUser(marker!.id, calleeId);
    expect(await callRepo.isHiddenForUser(privateCallId, calleeId)).toBe(true);
  });

  async function orderedWrites<First, Second>(
    first: (transactionDb: DrizzleDb) => Promise<First>,
    second: () => Promise<Second>,
  ) {
    let signalLocked!: (pid: number) => void;
    let release!: () => void;
    const locked = new Promise<number>((resolve) => {
      signalLocked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transactionDb = Object.create(db) as DrizzleDb;
    transactionDb.transaction = (work, config) =>
      db.transaction(async (tx) => {
        const result = await work(tx);
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        signalLocked(rows[0]!.pid);
        await gate;
        return result;
      }, config);
    const firstWrite = first(transactionDb);
    let secondWrite: Promise<Second> | undefined;
    try {
      const blocker = await Promise.race([
        locked,
        firstWrite.then(() => {
          throw new Error("Expected the first write to hold a lock");
        }),
      ]);
      secondWrite = second();
      void secondWrite.catch(() => {});
      await vi.waitFor(
        async () => {
          const blocked = await pool.query(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
            [blocker],
          );
          expect(blocked.rows).toHaveLength(1);
        },
        { timeout: 3_000 },
      );
      release();
      return await Promise.allSettled([firstWrite, secondWrite]);
    } finally {
      release();
      await Promise.allSettled([firstWrite, secondWrite]);
    }
  }

  it.each([true, false])(
    "serializes reaction and Delete for me (hide first=%s)",
    async (hideFirst) => {
      const racingCall = await callRepo.createCall({
        conversationId,
        callerId,
        calleeId,
        media: "VOICE",
        status: "RINGING",
      });
      await callRepo.updateStatus(racingCall.id, ["RINGING"], {
        status: "COMPLETED",
        endedAt: new Date(),
      });
      const [marker] = await db.select().from(messages).where(eq(messages.callId, racingCall.id));
      const hide = (repo: MessagePgRepository) => repo.hideForUser(marker!.id, callerId);
      const react = (repo: MessagePgRepository) => repo.reactMessage(callerId, marker!.id, "👍");
      if (hideFirst) {
        const [hidden, reaction] = await orderedWrites(
          (writer) => hide(new MessagePgRepository(writer)),
          () => react(messageRepo),
        );
        expect(hidden.status).toBe("fulfilled");
        expect(reaction).toMatchObject({
          status: "rejected",
          reason: { code: "MESSAGE_NOT_FOUND" },
        });
      } else {
        const results = await orderedWrites(
          (writer) => react(new MessagePgRepository(writer)),
          () => hide(messageRepo),
        );
        expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
      }
      const stored = await db
        .select()
        .from(messageReactions)
        .where(eq(messageReactions.messageId, marker!.id));
      expect(stored).toHaveLength(hideFirst ? 0 : 1);
      expect(await conversationRepo.getMessageRecipientUserIds(conversationId, marker!.id)).toEqual(
        [calleeId],
      );
      await expect(callRepo.isHiddenForUser(racingCall.id, callerId)).resolves.toBe(false);
    },
  );

  it.each([true, false])(
    "serializes reaction and a group member leaving (leave first=%s)",
    async (leaveFirst) => {
      const groupId = uuidv7();
      const messageId = uuidv7();
      await db.insert(conversations).values({
        id: groupId,
        creatorId: callerId,
        kind: "GROUP",
        title: "Reaction eligibility test",
      });
      try {
        await db.insert(conversationParticipants).values([
          {
            conversationId: groupId,
            userId: callerId,
            role: "ADMIN",
            historyBoundaryWasEmpty: true,
          },
          {
            conversationId: groupId,
            userId: calleeId,
            role: "MEMBER",
            historyBoundaryWasEmpty: true,
          },
        ]);
        await db.insert(messages).values({
          id: messageId,
          conversationId: groupId,
          senderId: callerId,
          kind: "TEXT",
          body: "Group message",
        });
        const leave = (repo: ConversationPgRepository) => repo.leaveGroup(groupId, calleeId);
        const react = (repo: MessagePgRepository) => repo.reactMessage(calleeId, messageId, "❤️");
        if (leaveFirst) {
          const [left, reaction] = await orderedWrites(
            (writer) => leave(new ConversationPgRepository(writer)),
            () => react(messageRepo),
          );
          expect(left.status).toBe("fulfilled");
          expect(reaction).toMatchObject({
            status: "rejected",
            reason: { code: "NOT_PARTICIPANT" },
          });
        } else {
          const results = await orderedWrites(
            (writer) => react(new MessagePgRepository(writer)),
            () => leave(conversationRepo),
          );
          expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
        }
        const stored = await db
          .select()
          .from(messageReactions)
          .where(eq(messageReactions.messageId, messageId));
        expect(stored).toHaveLength(leaveFirst ? 0 : 1);
        // Rejoining with the old message as the boundary leaves it out of scope.
        await conversationRepo.addGroupMembers(groupId, callerId, [calleeId]);
        await expect(react(messageRepo)).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });
        expect(await conversationRepo.getMessageRecipientUserIds(groupId, messageId)).toEqual([
          callerId,
        ]);
      } finally {
        await db.delete(conversations).where(eq(conversations.id, groupId));
      }
    },
  );

  it("does not use a call card as the fallback inbox preview", async () => {
    const latest = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId: callerId,
      body: "Latest visible message",
    });
    await messageRepo.hideForUser(latest.message.id, calleeId);
    const inbox = await conversationRepo.findById(conversationId, calleeId);
    expect(inbox?.lastMessagePreview).toBe("Older message");
    expect(inbox?.lastMessageSenderId).toBe(callerId);
    expect(inbox?.lastMessageAt).toEqual(oldMessageAt);
    await db.delete(messages).where(eq(messages.id, latest.message.id));
    await db
      .update(conversations)
      .set({
        lastMessageId: olderMessageId,
        lastMessageAt: oldMessageAt,
        lastMessagePreview: "Older message",
      })
      .where(eq(conversations.id, conversationId));
  });

  it("backfills a legacy terminal call once without moving the inbox or adding unread", async () => {
    const legacyCallId = uuidv7();
    const endedAt = new Date();
    await db.insert(calls).values({
      id: legacyCallId,
      conversationId,
      callerId,
      calleeId,
      media: "VOICE",
      status: "MISSED",
      endedAt,
    });

    expect(await backfillCallEvents(db, { dryRun: true, batchSize: 1 })).toMatchObject({
      examined: 1,
      inserted: 0,
    });
    expect(await db.select().from(messages).where(eq(messages.callId, legacyCallId))).toHaveLength(
      0,
    );
    expect(await backfillCallEvents(db, { batchSize: 1 })).toMatchObject({
      examined: 1,
      inserted: 1,
    });
    expect(await backfillCallEvents(db, { batchSize: 1 })).toMatchObject({
      examined: 0,
      inserted: 0,
    });
    const markers = await db.select().from(messages).where(eq(messages.callId, legacyCallId));
    expect(markers).toHaveLength(1);
    expect(markers[0]?.createdAt).toEqual(endedAt);
    const [conversation] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    expect(conversation).toMatchObject({
      lastMessageId: olderMessageId,
      lastMessageAt: oldMessageAt,
      lastMessagePreview: "Older message",
    });
    expect(await conversationRepo.countUnread(conversationId, calleeId)).toBe(1);
  });

  it("clears every page for one participant and preserves ongoing calls and chat markers", async () => {
    const incomingId = uuidv7();
    const ongoingId = uuidv7();
    await db.insert(calls).values([
      {
        id: incomingId,
        conversationId,
        callerId: calleeId,
        calleeId: callerId,
        media: "VOICE",
        status: "RINGING",
      },
      {
        id: ongoingId,
        conversationId,
        callerId,
        calleeId,
        media: "VIDEO",
        status: "RINGING",
      },
    ]);
    const firstPage = await callRepo.findCallsByUser(callerId, 1);
    expect(firstPage.hasMore).toBe(true);

    await callRepo.updateStatus(incomingId, ["RINGING"], {
      status: "COMPLETED",
      endedAt: new Date(),
    });
    await callRepo.hideAllHistoryForUser(callerId);
    await callRepo.hideAllHistoryForUser(callerId);

    expect((await callRepo.findCallsByUser(callerId, 1)).items.map((call) => call.id)).toEqual([
      ongoingId,
    ]);
    expect((await callRepo.findCallsByUser(callerId, 1)).hasMore).toBe(false);
    expect((await callRepo.findCallsByUser(calleeId, 20)).items.map((call) => call.id)).toEqual(
      expect.arrayContaining([incomingId, ongoingId]),
    );
    expect((await callRepo.findCallsByConversation(conversationId, callerId, 20)).items).toEqual([
      expect.objectContaining({ id: ongoingId }),
    ]);
    expect(
      (await messageRepo.findTimeline(conversationId, callerId)).items.some(
        (item) => item.callId === incomingId,
      ),
    ).toBe(true);
    expect(await callRepo.findById(incomingId)).not.toBeNull();
  });
});
