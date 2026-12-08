import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/configs/schema.js";
import { failAvatarCleanupJobs } from "../../src/domain/conversation/avatar-cleanup.pg.js";
import { AVATAR_CLEANUP_MAX_ATTEMPTS } from "../../src/domain/conversation/constants.js";
import {
  avatarCleanupJobs,
  conversationParticipants,
  conversations,
} from "../../src/domain/conversation/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { users } from "../../src/domain/user/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];
const localTestDatabase =
  databaseUrl &&
  ["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname) &&
  /test/i.test(new URL(databaseUrl).pathname);

describe.skipIf(!localTestDatabase)("reconnect changes on PostgreSQL", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle(pool, { schema });
  const repository = new MessagePgRepository(db);
  const conversationId = uuid();
  const author = uuid();
  const viewer = uuid();
  const lateJoiner = uuid();
  const usersInTest = [author, viewer, lateJoiner];

  beforeAll(async () => {
    await db.insert(users).values(
      usersInTest.map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `sync_${id.slice(-12)}`,
        fullName: "Sync fixture",
      })),
    );
    await db
      .insert(conversations)
      .values({ id: conversationId, kind: "GROUP", title: "Sync fixture" });
    await db.insert(conversationParticipants).values(
      [author, viewer].map((userId) => ({
        conversationId,
        userId,
        historyBoundaryWasEmpty: true,
      })),
    );
  });

  afterAll(async () => {
    await db.delete(avatarCleanupJobs).where(eq(avatarCleanupJobs.conversationId, conversationId));
    await db.delete(conversations).where(eq(conversations.id, conversationId));
    await db.delete(users).where(inArray(users.id, usersInTest));
    await pool.end();
  });

  const send = async (body: string) =>
    (
      await repository.createMessageWithConversationUpdate({
        conversationId,
        senderId: author,
        body,
      })
    ).message;

  it("paginates committed creations, edits, revocations, reactions and viewer-specific hides", async () => {
    const edit = await send("Original text");
    const revoke = await send("Revoke this text");
    const hide = await send("Hide only for viewer");
    const viewerCursor = (await repository.findTimeline(conversationId, viewer)).syncCursor!;
    const authorCursor = (await repository.findTimeline(conversationId, author)).syncCursor!;

    await db.insert(conversationParticipants).values({
      conversationId,
      userId: lateJoiner,
      historyBoundaryMessageId: hide.id,
      historyBoundaryCreatedAt: hide.createdAt,
    });
    const joinCursor = (await repository.findTimeline(conversationId, lateJoiner)).syncCursor!;

    const newest = await send("Sent while offline");
    await repository.updateBody(edit.id, author, "Edited while offline");
    await repository.softDelete(revoke.id, author);
    await repository.hideForUser(hide.id, viewer);
    await repository.reactMessage(author, edit.id, "👍");

    const first = await repository.findTimeline(
      conversationId,
      viewer,
      undefined,
      1,
      undefined,
      viewerCursor,
    );
    expect(first).toMatchObject({ createdIds: [newest.id], removedIds: [], hasMore: true });
    expect(first.items.map(({ id }) => id)).toEqual([newest.id]);

    const rest = await repository.findTimeline(
      conversationId,
      viewer,
      undefined,
      50,
      undefined,
      first.syncCursor,
    );
    expect(rest).toMatchObject({ createdIds: [], removedIds: [hide.id], hasMore: false });
    expect(rest.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: edit.id,
          body: "Edited while offline",
          reactions: [expect.objectContaining({ emoji: "👍" })],
        }),
        expect.objectContaining({ id: revoke.id, deletedAt: expect.any(Date) }),
      ]),
    );
    expect(
      (
        await repository.findTimeline(
          conversationId,
          author,
          undefined,
          50,
          undefined,
          authorCursor,
        )
      ).removedIds,
    ).toEqual([]);

    const late = await repository.findTimeline(
      conversationId,
      lateJoiner,
      undefined,
      50,
      undefined,
      joinCursor,
    );
    expect(late.items.map(({ id }) => id)).toEqual([newest.id]);
    expect(late.createdIds).toEqual([newest.id]);
    expect(late.removedIds).toEqual([]);

    const idle = await repository.findTimeline(
      conversationId,
      viewer,
      undefined,
      50,
      undefined,
      rest.syncCursor,
    );
    expect(idle).toMatchObject({ items: [], hasMore: false, syncCursor: rest.syncCursor });
    const foreign = await repository.findTimeline(
      conversationId,
      viewer,
      undefined,
      50,
      undefined,
      authorCursor,
    );
    expect(foreign).toMatchObject({ items: [], resetRequired: true });

    await db
      .update(conversationParticipants)
      .set({ joinGeneration: 2n })
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, viewer),
        ),
      );
    const rejoined = await repository.findTimeline(
      conversationId,
      viewer,
      undefined,
      50,
      undefined,
      rest.syncCursor,
    );
    expect(rejoined).toMatchObject({ items: [], resetRequired: true });
  });

  it("records retries and stops an exhausted avatar cleanup job", async () => {
    const pending = uuid();
    const exhausted = uuid();
    await db.insert(avatarCleanupJobs).values([
      { id: pending, conversationId, objectKey: `fixture/${pending}` },
      {
        id: exhausted,
        conversationId,
        objectKey: `fixture/${exhausted}`,
        attempts: AVATAR_CLEANUP_MAX_ATTEMPTS - 1,
      },
    ]);
    await failAvatarCleanupJobs(db, [
      { id: pending, attempts: 0, error: "Storage unavailable" },
      { id: exhausted, attempts: AVATAR_CLEANUP_MAX_ATTEMPTS - 1, error: "Storage unavailable" },
    ]);
    const rows = await db
      .select()
      .from(avatarCleanupJobs)
      .where(inArray(avatarCleanupJobs.id, [pending, exhausted]));
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: pending,
          attempts: 1,
          status: "PENDING",
          lastError: "Storage unavailable",
        }),
        expect.objectContaining({
          id: exhausted,
          attempts: AVATAR_CLEANUP_MAX_ATTEMPTS,
          status: "FAILED",
        }),
      ]),
    );
  });
});
