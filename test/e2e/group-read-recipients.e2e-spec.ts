import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import * as schema from "../../src/configs/schema.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import { messageHiddenForUsers, messages } from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";

const testUrl = process.env["READ_RECIPIENTS_E2E_DATABASE_URL"];
const localTestDatabase = testUrl
  ? (() => {
      const url = new URL(testUrl);
      return ["127.0.0.1", "localhost"].includes(url.hostname) && /test/i.test(url.pathname);
    })()
  : false;

describe.skipIf(!localTestDatabase)("group read recipients on isolated PostgreSQL", () => {
  let pool: Pool;
  const senderId = uuidv7();
  const memberId = uuidv7();
  const lateMemberId = uuidv7();
  const conversationId = uuidv7();
  const firstMessageId = uuidv7();
  const secondMessageId = uuidv7();
  const firstAt = new Date(Date.now() - 60_000);
  const secondAt = new Date(Date.now() - 30_000);

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl });
    const db = drizzle(pool, { schema });
    await db.insert(users).values(
      [senderId, memberId, lateMemberId].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `r_${id.slice(-12)}`,
        fullName: "Read recipient test",
      })),
    );
    await db.insert(conversations).values({
      id: conversationId,
      kind: "GROUP",
      title: "Read recipient test",
      creatorId: senderId,
    });
    await db.insert(messages).values([
      {
        id: firstMessageId,
        conversationId,
        senderId,
        kind: "TEXT",
        body: "Before late member joined",
        createdAt: firstAt,
      },
      {
        id: secondMessageId,
        conversationId,
        senderId,
        kind: "TEXT",
        body: "After late member joined",
        createdAt: secondAt,
      },
    ]);
    await db.insert(conversationParticipants).values([
      { conversationId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
      { conversationId, userId: memberId, historyBoundaryWasEmpty: true },
      {
        conversationId,
        userId: lateMemberId,
        historyBoundaryMessageId: firstMessageId,
        historyBoundaryCreatedAt: firstAt,
      },
    ]);
  });

  afterAll(async () => {
    if (pool) {
      const db = drizzle(pool, { schema });
      await db.delete(conversations).where(eq(conversations.id, conversationId));
      await db.delete(users).where(inArray(users.id, [senderId, memberId, lateMemberId]));
      await pool.end();
    }
  });

  it("filters read updates by each active member's history boundary and hidden messages", async () => {
    const db = drizzle(pool, { schema });
    const repo = new ConversationPgRepository(db);
    expect((await repo.getMessageRecipientUserIds(conversationId, firstMessageId)).sort()).toEqual(
      [senderId, memberId].sort(),
    );
    expect((await repo.getMessageRecipientUserIds(conversationId, secondMessageId)).sort()).toEqual(
      [senderId, memberId, lateMemberId].sort(),
    );

    await db.insert(messageHiddenForUsers).values({ messageId: secondMessageId, userId: memberId });
    expect((await repo.getMessageRecipientUserIds(conversationId, secondMessageId)).sort()).toEqual(
      [senderId, lateMemberId].sort(),
    );
  });
});
