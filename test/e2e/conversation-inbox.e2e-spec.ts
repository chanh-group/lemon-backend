import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/configs/schema.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import { messageHiddenForUsers, messages } from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";

const databaseUrl = process.env["CONVERSATION_E2E_DATABASE_URL"];

describe.skipIf(!databaseUrl)("conversation inbox on PostgreSQL", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle(pool, { schema });
  const repo = new ConversationPgRepository(db);
  const senderId = uuidv7();
  const viewerId = uuidv7();
  const conversationId = uuidv7();
  const visibleMessageId = uuidv7();
  const hiddenMessageId = uuidv7();
  const visibleAt = new Date("2026-01-01T00:00:00.000Z");
  const hiddenAt = new Date("2026-01-01T00:01:00.000Z");

  beforeAll(async () => {
    await db.insert(users).values([
      {
        id: senderId,
        email: `${senderId}@example.test`,
        username: `s_${senderId.slice(-12)}`,
        fullName: "Inbox sender",
      },
      {
        id: viewerId,
        email: `${viewerId}@example.test`,
        username: `v_${viewerId.slice(-12)}`,
        fullName: "Inbox viewer",
      },
    ]);
    await db.insert(conversations).values({
      id: conversationId,
      kind: "GROUP",
      title: "Inbox fallback test",
      creatorId: senderId,
      lastMessageId: hiddenMessageId,
      lastMessageAt: hiddenAt,
      lastMessagePreview: "not visible",
    });
    await db.insert(conversationParticipants).values([
      { conversationId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
      { conversationId, userId: viewerId, historyBoundaryWasEmpty: true },
    ]);
    await db.insert(messages).values([
      {
        id: visibleMessageId,
        conversationId,
        senderId,
        kind: "TEXT",
        body: "visible fallback",
        createdAt: visibleAt,
      },
      {
        id: hiddenMessageId,
        conversationId,
        senderId,
        kind: "TEXT",
        body: "not visible",
        createdAt: hiddenAt,
      },
    ]);
    await db.insert(messageHiddenForUsers).values({
      messageId: hiddenMessageId,
      userId: viewerId,
    });
  });

  afterAll(async () => {
    await db.delete(conversations).where(eq(conversations.id, conversationId));
    await db.delete(users).where(eq(users.id, senderId));
    await db.delete(users).where(eq(users.id, viewerId));
    await pool.end();
  });

  it("loads one authorized fallback row and a nonzero count in the details snapshot", async () => {
    const page = await repo.findUserConversations(viewerId, 10);

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: conversationId,
      lastMessagePreview: "visible fallback",
      lastMessageSenderId: senderId,
      lastMessageAt: visibleAt,
      memberCount: 2,
    });
    await expect(repo.findById(conversationId, viewerId)).resolves.toMatchObject({
      lastMessagePreview: "visible fallback",
      lastMessageSenderId: senderId,
      lastMessageAt: visibleAt,
      memberCount: 2,
    });
  });
});
