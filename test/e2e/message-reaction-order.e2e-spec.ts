import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import * as schema from "../../src/configs/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { toMessageResponse } from "../../src/domain/message/dto/mapper.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("reaction recency on PostgreSQL", () => {
  const applicationName = `reaction-order-${uuid()}`;
  const pool = new Pool({ connectionString: url });
  const workerPool = new Pool({ connectionString: url, application_name: applicationName });
  const db = drizzle(pool, { schema });
  const repo = new MessagePgRepository(db);
  const worker = new MessagePgRepository(drizzle(workerPool, { schema }));
  const conversationId = uuid();
  const userIds = Array.from({ length: 4 }, () => uuid());

  beforeAll(async () => {
    await db.insert(schema.users).values(
      userIds.map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `r${id.replaceAll("-", "").slice(-18)}`,
        fullName: "Reaction fixture",
      })),
    );
    await db
      .insert(schema.conversations)
      .values({ id: conversationId, kind: "GROUP", title: "Reactions" });
    await db.insert(schema.conversationParticipants).values(
      userIds.map((userId) => ({
        conversationId,
        userId,
        historyBoundaryWasEmpty: true,
      })),
    );
  });

  afterAll(async () => {
    try {
      await db.delete(schema.conversations).where(eq(schema.conversations.id, conversationId));
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    } finally {
      await Promise.all([pool.end(), workerPool.end()]);
    }
  });

  const message = async () =>
    (
      await repo.createMessageWithConversationUpdate({
        conversationId,
        senderId: userIds[0]!,
        body: "reaction order",
        clientMsgId: uuid(),
      })
    ).message;

  const row = (messageId: string, index: number, emoji: string, seconds: number) => ({
    messageId,
    userId: userIds[index]!,
    emoji,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)),
  });

  it("returns the same newest-first summaries from the timeline and single-message reads", async () => {
    const { id } = await message();
    await db
      .insert(schema.messageReactions)
      .values([row(id, 0, "👍", 1), row(id, 1, "❤️", 2), row(id, 2, "😆", 3), row(id, 3, "👍", 4)]);
    const timeline = await repo.findTimeline(conversationId, userIds[0]!);
    const listed = timeline.items.find((item) => item.id === id)!;
    const detail = (await repo.findById(id))!;
    const summaries = toMessageResponse(listed).reactions!;
    expect(summaries.map(({ emoji, count }) => ({ emoji, count }))).toEqual([
      { emoji: "👍", count: 2 },
      { emoji: "😆", count: 1 },
      { emoji: "❤️", count: 1 },
    ]);
    expect(toMessageResponse(detail).reactions).toEqual(summaries);
    expect(summaries.reduce((sum, r) => sum + r.count, 0)).toBe(4);
  });

  it("reorders on change and recalculates from remaining reactions on toggle-off", async () => {
    const { id } = await message();
    await db
      .insert(schema.messageReactions)
      .values([row(id, 0, "👍", 1), row(id, 1, "❤️", 2), row(id, 2, "😆", 3), row(id, 3, "👍", 4)]);
    const changed = await repo.reactMessage(userIds[0]!, id, "❤️");
    expect(changed.reactions.map(({ emoji, count }) => ({ emoji, count }))).toEqual([
      { emoji: "❤️", count: 2 },
      { emoji: "👍", count: 1 },
      { emoji: "😆", count: 1 },
    ]);
    const removed = await repo.reactMessage(userIds[0]!, id, "❤️");
    expect(removed.reactions.map(({ emoji, count }) => ({ emoji, count }))).toEqual([
      { emoji: "👍", count: 1 },
      { emoji: "😆", count: 1 },
      { emoji: "❤️", count: 1 },
    ]);
    expect(toMessageResponse((await repo.findById(id))!).reactions).toEqual(removed.reactions);
  });

  it.each([false, true])(
    "timestamps an effective reaction after waiting for a write lock (existing=%s)",
    async (existing) => {
      const { id } = await message();
      if (existing) await db.insert(schema.messageReactions).values(row(id, 0, "👍", 1));
      const client = await pool.connect();
      let open = false;
      let pending: Promise<unknown> | undefined;
      try {
        await client.query("BEGIN");
        open = true;
        await client.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [
          conversationId,
        ]);
        pending = worker.reactMessage(userIds[0]!, id, "😆");
        await vi.waitFor(
          async () => {
            const result = await pool.query<{ waiting: boolean }>(
              "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock') AS waiting",
              [applicationName],
            );
            expect(result.rows[0]!.waiting).toBe(true);
          },
          { timeout: 5000, interval: 20 },
        );
        await client.query(
          "INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, clock_timestamp())",
          [id, userIds[1], "❤️"],
        );
        await client.query("COMMIT");
        open = false;
        await pending;
        const comparison = await pool.query<{ is_newer: boolean }>(
          "SELECT a.created_at > b.created_at AS is_newer FROM message_reactions a JOIN message_reactions b ON a.message_id = b.message_id WHERE a.message_id = $1 AND a.user_id = $2 AND b.user_id = $3",
          [id, userIds[0], userIds[1]],
        );
        expect(comparison.rows[0]!.is_newer).toBe(true);
      } finally {
        if (open) await client.query("ROLLBACK");
        client.release();
        if (pending) await pending;
      }
    },
  );
});
