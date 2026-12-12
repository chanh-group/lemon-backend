import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/configs/schema.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import { messageHiddenForUsers, messages } from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];

// UUIDv7 ids establish a predictable id order for messages sharing a timestamp.
const tieBeforeMarkerId = "018f0000-0000-7000-8000-000000000001";
const readMarkerId = "018f0000-0000-7000-8000-000000000002";
const tieAfterMarkerId = "018f0000-0000-7000-8000-000000000003";

describe.skipIf(!databaseUrl)("count unread by conversation ids on PostgreSQL", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle(pool, { schema });
  const repo = new ConversationPgRepository(db);
  const [userId, senderId, outsiderId] = [uuidv7(), uuidv7(), uuidv7()];
  const [
    readConversationId,
    joinedConversationId,
    emptyConversationId,
    leftConversationId,
    privateConversationId,
  ] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const conversationIds = [
    readConversationId,
    joinedConversationId,
    emptyConversationId,
    leftConversationId,
    privateConversationId,
  ];
  const sharedTimestamp = new Date("2025-01-01T00:00:00.000Z");
  const joinedAt = new Date("2025-01-01T00:00:00.000Z");
  const afterJoinAt = new Date("2025-01-01T00:00:01.000Z");
  const afterReadAt = new Date("2025-01-01T00:00:02.000Z");
  const hiddenMessageId = uuidv7();

  beforeAll(async () => {
    await db.insert(users).values(
      [userId, senderId, outsiderId].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `u${id.replaceAll("-", "").slice(-18)}`,
        fullName: "Unread count test",
      })),
    );
    await db.insert(conversations).values(
      conversationIds.map((id) => ({
        id,
        kind: "GROUP" as const,
        title: "Unread count test",
        creatorId: senderId,
      })),
    );
    await db.insert(conversationParticipants).values([
      {
        conversationId: readConversationId,
        userId,
        role: "MEMBER",
        historyBoundaryWasEmpty: true,
        lastReadMessageId: readMarkerId,
        lastReadMessageCreatedAt: sharedTimestamp,
      },
      {
        conversationId: readConversationId,
        userId: senderId,
        role: "ADMIN",
        historyBoundaryWasEmpty: true,
      },
      {
        conversationId: joinedConversationId,
        userId,
        role: "MEMBER",
        joinedAt,
        historyBoundaryWasEmpty: false,
      },
      {
        conversationId: emptyConversationId,
        userId,
        role: "MEMBER",
        historyBoundaryWasEmpty: true,
      },
      {
        conversationId: leftConversationId,
        userId,
        role: "MEMBER",
        historyBoundaryWasEmpty: true,
        leftAt: new Date(),
      },
      {
        conversationId: privateConversationId,
        userId: outsiderId,
        role: "ADMIN",
        historyBoundaryWasEmpty: true,
      },
    ]);
    await db.insert(messages).values([
      {
        id: tieBeforeMarkerId,
        conversationId: readConversationId,
        senderId,
        kind: "TEXT",
        body: "Before marker in timestamp tie",
        createdAt: sharedTimestamp,
      },
      {
        id: readMarkerId,
        conversationId: readConversationId,
        senderId,
        kind: "TEXT",
        body: "Read marker",
        createdAt: sharedTimestamp,
      },
      {
        id: tieAfterMarkerId,
        conversationId: readConversationId,
        senderId,
        kind: "TEXT",
        body: "After marker in timestamp tie",
        createdAt: sharedTimestamp,
      },
      {
        id: hiddenMessageId,
        conversationId: readConversationId,
        senderId,
        kind: "TEXT",
        body: "Hidden from reader",
        createdAt: afterReadAt,
      },
      {
        conversationId: readConversationId,
        senderId: userId,
        kind: "TEXT",
        body: "Own message",
        createdAt: new Date(afterReadAt.getTime() + 1_000),
      },
      {
        conversationId: readConversationId,
        senderId,
        kind: "TEXT",
        body: "Unread after marker",
        createdAt: afterReadAt,
      },
      {
        conversationId: joinedConversationId,
        senderId,
        kind: "TEXT",
        body: "At join boundary",
        createdAt: joinedAt,
      },
      {
        conversationId: joinedConversationId,
        senderId,
        kind: "TEXT",
        body: "After join boundary",
        createdAt: afterJoinAt,
      },
      {
        conversationId: leftConversationId,
        senderId,
        kind: "TEXT",
        body: "Not countable after leaving",
        createdAt: afterJoinAt,
      },
      {
        conversationId: privateConversationId,
        senderId,
        kind: "TEXT",
        body: "Not authorized",
        createdAt: afterJoinAt,
      },
    ]);
    await db.insert(messageHiddenForUsers).values({ messageId: hiddenMessageId, userId });
  });

  afterAll(async () => {
    await db.delete(messageHiddenForUsers).where(eq(messageHiddenForUsers.userId, userId));
    await db.delete(conversations).where(inArray(conversations.id, conversationIds));
    await db.delete(users).where(inArray(users.id, [userId, senderId, outsiderId]));
    await pool.end();
  });

  it("honors read and join boundaries, hidden messages, active membership, and empty counts", async () => {
    const result = await repo.countUnreadByConversationIds([...conversationIds, uuidv7()], userId);

    expect(result).toEqual(
      new Map([
        [readConversationId, 2],
        [joinedConversationId, 1],
      ]),
    );
    await expect(repo.countUnreadByConversationIds([], userId)).resolves.toEqual(new Map());
  });
  it("returns the persisted cursor for backward requests and keeps newer messages unread", async () => {
    const confirmed = await repo.updateLastRead(readConversationId, userId, tieAfterMarkerId);
    expect(confirmed.lastReadMessageId).toBe(tieAfterMarkerId);
    expect(confirmed.readAt).toBeInstanceOf(Date);
    const stale = await repo.updateLastRead(readConversationId, userId, tieBeforeMarkerId);
    expect(stale).toEqual(confirmed);
    await expect(repo.countUnread(readConversationId, userId)).resolves.toBe(1);
    const concurrent = await Promise.all([
      repo.updateLastRead(readConversationId, userId, readMarkerId),
      repo.updateLastRead(readConversationId, userId, tieBeforeMarkerId),
    ]);
    expect(concurrent).toEqual([confirmed, confirmed]);
  });
});
