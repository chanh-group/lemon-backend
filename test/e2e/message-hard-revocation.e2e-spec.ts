import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/configs/schema.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { MessageCleanupService } from "../../src/domain/message/cleanup.js";
import { calls } from "../../src/domain/call/schema.js";
import { MESSAGE_REVOKED_PREVIEW_TOKEN } from "../../src/domain/message/constants.js";
import {
  messageAttachments,
  messageCleanupJobs,
  messageReactions,
  messageTombstones,
  messages,
} from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";
import type { StorageService } from "../../src/utils/storage/store.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("hard revoke with PostgreSQL", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle(pool, { schema });
  const messageRepo = new MessagePgRepository(db);
  const conversationRepo = new ConversationPgRepository(db);
  const [senderId, memberId, lateMemberId, fallbackMemberId] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  const conversationId = uuidv7();
  const fallbackConversationId = uuidv7();

  beforeAll(async () => {
    process.env["MESSAGE_HARD_REVOKE_ENABLED"] = "true";
    process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = "true";
    process.env["MESSAGE_SHARED_KEYS_VERIFIED"] = "true";
    await db.insert(users).values([
      {
        id: senderId,
        email: `${senderId}@example.test`,
        username: `u${senderId.replaceAll("-", "").slice(-18)}`,
        fullName: "Sender Test",
      },
      {
        id: memberId,
        email: `${memberId}@example.test`,
        username: `u${memberId.replaceAll("-", "").slice(-18)}`,
        fullName: "Member Test",
      },
      {
        id: lateMemberId,
        email: `${lateMemberId}@example.test`,
        username: `u${lateMemberId.replaceAll("-", "").slice(-18)}`,
        fullName: "Late Member",
      },
      {
        id: fallbackMemberId,
        email: `${fallbackMemberId}@example.test`,
        username: `u${fallbackMemberId.replaceAll("-", "").slice(-18)}`,
        fullName: "Fallback Member",
      },
    ]);
    await db
      .insert(conversations)
      .values({ id: conversationId, kind: "GROUP", title: "Revoke Test", creatorId: senderId });
    await db.insert(conversationParticipants).values([
      { conversationId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
      { conversationId, userId: memberId, historyBoundaryWasEmpty: true },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(conversations)
      .where(
        sql`${conversations.id} IN (${conversationId}::uuid, ${fallbackConversationId}::uuid)`,
      );
    await db
      .delete(users)
      .where(
        sql`${users.id} IN (${senderId}::uuid, ${memberId}::uuid, ${lateMemberId}::uuid, ${fallbackMemberId}::uuid)`,
      );
    await pool.end();
    delete process.env["MESSAGE_HARD_REVOKE_ENABLED"];
    delete process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"];
    delete process.env["MESSAGE_SHARED_KEYS_VERIFIED"];
  });

  it("hydrates a mixed live and tombstone timeline across same-timestamp pagination", async () => {
    const groupId = uuidv7();
    const [boundaryId, liveId, tombstoneId, callMessageId] = [
      uuidv7(),
      uuidv7(),
      uuidv7(),
      uuidv7(),
    ].sort();
    const callId = uuidv7();
    await db
      .insert(conversations)
      .values({ id: groupId, kind: "GROUP", title: "Timeline hydration", creatorId: senderId });
    try {
      await db.insert(conversationParticipants).values([
        { conversationId: groupId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
        {
          conversationId: groupId,
          userId: memberId,
          historyBoundaryMessageId: boundaryId,
          historyBoundaryCreatedAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
          historyBoundaryWasEmpty: false,
        },
      ]);
      await db.insert(calls).values({
        id: callId,
        conversationId: groupId,
        callerId: senderId,
        calleeId: memberId,
        media: "VIDEO",
        status: "COMPLETED",
        startedAt: new Date("2026-01-01T00:00:00.001Z"),
        endedAt: new Date("2026-01-01T00:00:00.002Z"),
        endReason: "completed",
      });
      await db.insert(messages).values([
        {
          id: boundaryId,
          conversationId: groupId,
          senderId,
          body: "boundary",
          createdAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
        },
        {
          id: liveId,
          conversationId: groupId,
          senderId,
          body: "attachment",
          createdAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
        },
        {
          id: callMessageId,
          conversationId: groupId,
          senderId,
          kind: "CALL",
          callId,
          createdAt: sql`'2026-01-01 00:00:00.000900+00'::timestamptz`,
        },
      ]);
      await db.insert(messageTombstones).values({
        id: tombstoneId,
        conversationId: groupId,
        senderId,
        kind: "TEXT",
        contentCategory: "MESSAGE",
        createdAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
        deletedAt: sql`'2026-01-01 00:00:00.001000+00'::timestamptz`,
      });
      await db.insert(messageAttachments).values({
        messageId: liveId!,
        kind: "IMAGE",
        bucket: "test-bucket",
        objectKey: "timeline/image.png",
        fileName: "image.png",
        mimeType: "image/png",
        sizeBytes: 123,
        width: 10,
        height: 20,
      });
      await db.insert(messageReactions).values({
        messageId: liveId!,
        userId: memberId,
        emoji: "👍",
      });

      const firstPage = await messageRepo.findTimeline(groupId, memberId, undefined, 2);
      expect(firstPage.items.map((message) => message.id)).toEqual([callMessageId, tombstoneId]);
      expect(firstPage).toMatchObject({ hasMore: true, nextCursor: tombstoneId, authorized: true });
      expect(firstPage.items[0]).toMatchObject({
        id: callMessageId,
        call: { id: callId, media: "VIDEO", status: "COMPLETED", callerId: senderId },
      });
      expect(firstPage.items[1]).toMatchObject({
        id: tombstoneId,
        body: null,
        deletedAt: new Date("2026-01-01T00:00:00.001Z"),
        attachments: [],
        reactions: [],
      });

      const secondPage = await messageRepo.findTimeline(groupId, memberId, firstPage.nextCursor, 2);
      expect(secondPage.items.map((message) => message.id)).toEqual([liveId]);
      expect(secondPage).toMatchObject({ hasMore: false, authorized: true });
      expect(secondPage.items[0]).toMatchObject({
        id: liveId,
        attachments: [{ objectKey: "timeline/image.png", fileName: "image.png" }],
        reactions: [{ userId: memberId, emoji: "👍" }],
      });
    } finally {
      await db.delete(conversations).where(eq(conversations.id, groupId));
    }
  });

  it("loads timeline details independently without multiplying ordered message rows", async () => {
    const groupId = uuidv7();
    const [oldestTieId, middleTieId, newestTieId] = [uuidv7(), uuidv7(), uuidv7()].sort();
    const plainId = uuidv7();
    const richId = uuidv7();
    const [richCallId, emptyCallId] = [uuidv7(), uuidv7()];
    const [richCallMessageId, emptyCallMessageId] = [newestTieId, middleTieId];
    const tombstoneId = oldestTieId;
    const tieTime = sql`'2026-02-03 04:05:06.000300+00'::timestamptz`;
    await db
      .insert(conversations)
      .values({ id: groupId, kind: "GROUP", title: "Detail hydration", creatorId: senderId });
    try {
      await db.insert(conversationParticipants).values([
        { conversationId: groupId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
        { conversationId: groupId, userId: memberId, historyBoundaryWasEmpty: true },
      ]);
      await db.insert(calls).values([
        {
          id: richCallId,
          conversationId: groupId,
          callerId: senderId,
          calleeId: memberId,
          media: "VIDEO",
          status: "COMPLETED",
          startedAt: new Date("2026-02-03T04:05:06.000Z"),
          answeredAt: new Date("2026-02-03T04:05:08.000Z"),
          endedAt: new Date("2026-02-03T04:05:11.000Z"),
          endReason: "completed",
        },
        {
          id: emptyCallId,
          conversationId: groupId,
          callerId: memberId,
          calleeId: senderId,
          media: "VOICE",
          status: "MISSED",
          startedAt: new Date("2026-02-03T04:05:12.000Z"),
          endReason: "no_answer",
        },
      ]);
      await db.insert(messages).values([
        {
          id: plainId,
          conversationId: groupId,
          senderId,
          body: "no details",
          createdAt: sql`'2026-02-03 04:05:06.000100+00'::timestamptz`,
        },
        {
          id: richId,
          conversationId: groupId,
          senderId,
          body: "multiple details",
          createdAt: sql`'2026-02-03 04:05:06.000200+00'::timestamptz`,
        },
        {
          id: richCallMessageId,
          conversationId: groupId,
          senderId,
          kind: "CALL",
          callId: richCallId,
          createdAt: tieTime,
        },
        {
          id: emptyCallMessageId,
          conversationId: groupId,
          senderId: memberId,
          kind: "CALL",
          callId: emptyCallId,
          createdAt: tieTime,
        },
      ]);
      await db.insert(messageTombstones).values({
        id: tombstoneId,
        conversationId: groupId,
        senderId,
        kind: "TEXT",
        contentCategory: "MESSAGE",
        createdAt: tieTime,
        deletedAt: sql`'2026-02-03 04:05:06.000400+00'::timestamptz`,
      });
      await db.insert(messageAttachments).values([
        ...["rich/a.png", "rich/b.png", "rich/c.png"].map((objectKey, index) => ({
          messageId: richId,
          kind: "IMAGE" as const,
          bucket: "test-bucket",
          objectKey,
          fileName: `a${index}.png`,
          mimeType: "image/png",
          sizeBytes: 100 + index,
        })),
        ...["call/a.mp4", "call/b.mp4"].map((objectKey, index) => ({
          messageId: richCallMessageId,
          kind: "VIDEO" as const,
          bucket: "test-bucket",
          objectKey,
          fileName: `v${index}.mp4`,
          mimeType: "video/mp4",
          sizeBytes: 200 + index,
        })),
      ]);
      await db.insert(messageReactions).values([
        { messageId: richId, userId: senderId, emoji: "👍" },
        { messageId: richId, userId: memberId, emoji: "👍" },
        { messageId: richId, userId: lateMemberId, emoji: "❤️" },
        { messageId: richCallMessageId, userId: senderId, emoji: "🎉" },
        { messageId: richCallMessageId, userId: memberId, emoji: "🔥" },
      ]);

      const firstPage = await messageRepo.findTimeline(groupId, memberId, undefined, 3);
      expect(firstPage.items.map((message) => message.id)).toEqual([
        newestTieId,
        middleTieId,
        oldestTieId,
      ]);
      expect(firstPage).toMatchObject({ hasMore: true, nextCursor: oldestTieId, authorized: true });
      expect(firstPage.items[0]).toMatchObject({
        id: richCallMessageId,
        call: {
          id: richCallId,
          media: "VIDEO",
          status: "COMPLETED",
          durationSecs: 3,
        },
      });
      expect(firstPage.items[0]!.call!.startedAt).toBeInstanceOf(Date);
      expect(
        firstPage.items[0]!.attachments!.map((attachment) => attachment.objectKey).sort(),
      ).toEqual(["call/a.mp4", "call/b.mp4"]);
      expect(firstPage.items[0]!.reactions).toHaveLength(2);
      expect(firstPage.items[1]).toMatchObject({
        id: emptyCallMessageId,
        call: { id: emptyCallId, media: "VOICE", status: "MISSED", durationSecs: 0 },
        attachments: [],
        reactions: [],
      });
      expect(firstPage.items[2]).toMatchObject({
        id: tombstoneId,
        body: null,
        attachments: [],
        reactions: [],
      });

      const secondPage = await messageRepo.findTimeline(groupId, memberId, firstPage.nextCursor, 3);
      expect(secondPage.items.map((message) => message.id)).toEqual([richId, plainId]);
      expect(secondPage).toMatchObject({ hasMore: false, authorized: true });
      expect(
        secondPage.items[0]!.attachments!.map((attachment) => attachment.objectKey).sort(),
      ).toEqual(["rich/a.png", "rich/b.png", "rich/c.png"]);
      expect(secondPage.items[0]!.reactions).toHaveLength(3);
      expect(secondPage.items[0]!.reactions!.map((reaction) => reaction.emoji).sort()).toEqual([
        "❤️",
        "👍",
        "👍",
      ]);
      expect(secondPage.items[1]).toMatchObject({ attachments: [], reactions: [] });

      const allItems = [...firstPage.items, ...secondPage.items];
      expect(allItems).toHaveLength(5);
      expect(new Set(allItems.map((message) => message.id)).size).toBe(5);
      expect(allItems.map((message) => message.id)).toEqual([
        newestTieId,
        middleTieId,
        oldestTieId,
        richId,
        plainId,
      ]);
    } finally {
      await db.delete(conversations).where(eq(conversations.id, groupId));
    }
  });

  it("enforces microsecond boundaries and cursors for live messages and tombstones", async () => {
    const groupId = uuidv7();
    const ids = [uuidv7(), uuidv7(), uuidv7()].sort();
    const [afterId, boundaryId, beforeId] = ids;
    await db
      .insert(conversations)
      .values({ id: groupId, kind: "GROUP", title: "Precision", creatorId: senderId });
    try {
      await db.insert(conversationParticipants).values([
        { conversationId: groupId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
        {
          conversationId: groupId,
          userId: memberId,
          historyBoundaryMessageId: boundaryId,
          historyBoundaryCreatedAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
          historyBoundaryWasEmpty: false,
        },
      ]);
      await db.insert(messages).values([
        {
          id: beforeId,
          conversationId: groupId,
          senderId,
          body: "before",
          createdAt: sql`'2026-01-01 00:00:00.000100+00'::timestamptz`,
        },
        {
          id: boundaryId,
          conversationId: groupId,
          senderId,
          body: "boundary",
          createdAt: sql`'2026-01-01 00:00:00.000500+00'::timestamptz`,
        },
        {
          id: afterId,
          conversationId: groupId,
          senderId,
          body: "after",
          createdAt: sql`'2026-01-01 00:00:00.000900+00'::timestamptz`,
        },
      ]);
      expect((await messageRepo.findTimeline(groupId, memberId)).items.map((m) => m.id)).toEqual([
        afterId,
      ]);
      expect(await conversationRepo.canAccessMessage(groupId, memberId, beforeId!)).toBe(false);
      await expect(
        conversationRepo.updateLastRead(groupId, memberId, beforeId!),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await conversationRepo.updateLastRead(groupId, memberId, afterId!);
      expect(await conversationRepo.countUnread(groupId, memberId)).toBe(0);
      await messageRepo.softDelete(afterId!, senderId);
      expect((await messageRepo.findTimeline(groupId, memberId)).items.map((m) => m.id)).toEqual([
        afterId,
      ]);
      expect((await messageRepo.findTimeline(groupId, memberId, afterId)).items).toEqual([]);
    } finally {
      await db.delete(conversations).where(eq(conversations.id, groupId));
    }
  });

  it("shares only the authorized source attachment when copy-on-forward is disabled", async () => {
    const attachment = {
      bucket: "test-bucket",
      objectKey: `forward/${uuidv7()}`,
      kind: "FILE" as const,
      fileName: "x.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    };
    const source = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      attachments: [attachment],
    });
    process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = "false";
    try {
      const forwarded = await messageRepo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        kind: "FILE",
        isForwarded: true,
        forwardSourceMessageId: source.message.id,
        attachments: [attachment],
      });
      expect(forwarded.message.attachments?.[0]?.objectKey).toBe(attachment.objectKey);
      const unrelated = await messageRepo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "unrelated",
      });
      await expect(
        messageRepo.createMessageWithConversationUpdate({
          conversationId,
          senderId,
          kind: "FILE",
          isForwarded: true,
          forwardSourceMessageId: unrelated.message.id,
          attachments: [attachment],
        }),
      ).rejects.toMatchObject({ code: "INVALID_OBJECT_KEY" });
      await expect(
        messageRepo.createMessageWithConversationUpdate({
          conversationId,
          senderId,
          kind: "FILE",
          attachments: [attachment],
        }),
      ).rejects.toMatchObject({ code: "INVALID_OBJECT_KEY" });
    } finally {
      process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = "true";
    }
  });

  it("keeps a minimal tombstone, preserves per-user hiding and group boundary", async () => {
    const firstClientMsgId = uuidv7();
    const first = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "private before join",
      clientMsgId: firstClientMsgId,
    });
    const firstId = first.message.id;
    await messageRepo.hideForUser(firstId, memberId);

    await conversationRepo.addGroupMembers(conversationId, senderId, [lateMemberId]);
    const [lateMembership] = await db
      .select()
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, lateMemberId),
        ),
      );
    expect(lateMembership?.historyBoundaryMessageId).toBe(firstId);
    const second = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "reply after join",
      replyToId: firstId,
      clientMsgId: uuidv7(),
    });
    expect(
      (await messageRepo.findTimeline(conversationId, lateMemberId)).items.map((m) => m.id),
    ).toEqual([second.message.id]);

    const revoked = await messageRepo.softDelete(firstId, senderId);
    expect(revoked?.deletedAt).toBeInstanceOf(Date);
    expect(await db.select().from(messages).where(eq(messages.id, firstId))).toEqual([]);
    const tombstone = await db
      .select()
      .from(messageTombstones)
      .where(eq(messageTombstones.id, firstId));
    expect(tombstone).toHaveLength(1);
    expect(tombstone[0]).not.toHaveProperty("body");
    expect(await conversationRepo.canAccessMessage(conversationId, senderId, firstId)).toBe(true);
    await conversationRepo.updateLastRead(conversationId, senderId, firstId);
    const [readMarker] = await db
      .select({
        id: conversationParticipants.lastReadMessageId,
        createdAt: conversationParticipants.lastReadMessageCreatedAt,
      })
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, senderId),
        ),
      );
    expect(readMarker).toEqual({ id: firstId, createdAt: tombstone[0].createdAt });
    // Simulate an existing cursor whose timestamp was not populated before
    // the referenced message was hard-revoked.
    await db
      .update(conversationParticipants)
      .set({ lastReadMessageCreatedAt: null })
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, senderId),
        ),
      );
    await db
      .update(conversationParticipants)
      .set({ historyBoundaryCreatedAt: null })
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, lateMemberId),
        ),
      );
    const backfill = await conversationRepo.backfillRevocationBoundaries();
    expect(backfill).toMatchObject({ unresolvedBoundaries: 0, unresolvedReads: 0 });
    expect(backfill.boundaries).toBeGreaterThanOrEqual(1);
    expect(backfill.reads).toBeGreaterThanOrEqual(1);
    const [restoredRead] = await db
      .select({ createdAt: conversationParticipants.lastReadMessageCreatedAt })
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.userId, senderId),
        ),
      );
    expect(restoredRead.createdAt).toEqual(tombstone[0].createdAt);
    await expect(
      conversationRepo.updateLastRead(conversationId, memberId, firstId),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      conversationRepo.updateLastRead(conversationId, lateMemberId, firstId),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      (await messageRepo.findTimeline(conversationId, senderId)).items.map((m) => m.id),
    ).toContain(firstId);
    expect(
      (await messageRepo.findTimeline(conversationId, memberId)).items.map((m) => m.id),
    ).not.toContain(firstId);
    expect(
      (await messageRepo.findTimeline(conversationId, lateMemberId)).items.map((m) => m.id),
    ).not.toContain(firstId);
    expect(await messageRepo.findReplyTargets(conversationId, [firstId], lateMemberId)).toEqual([]);
    const target = await messageRepo.findReplyTargets(conversationId, [firstId], senderId);
    expect(target[0]).toMatchObject({ id: firstId, body: null, contentCategory: "MESSAGE" });
    const newestPage = await messageRepo.findTimeline(conversationId, senderId, undefined, 1);
    expect(newestPage).toMatchObject({ hasMore: true, nextCursor: second.message.id });
    expect(newestPage.items.map((m) => m.id)).toEqual([second.message.id]);
    expect(
      (
        await messageRepo.findTimeline(conversationId, senderId, newestPage.nextCursor, 1)
      ).items.map((m) => m.id),
    ).toEqual([firstId]);
    expect(
      (await messageRepo.findTimeline(conversationId, senderId, undefined, 1, firstId)).items.map(
        (m) => m.id,
      ),
    ).toEqual([second.message.id]);
    expect((await messageRepo.softDelete(firstId, senderId))?.id).toBe(firstId);
    const retriedSend = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "private before join",
      clientMsgId: firstClientMsgId,
    });
    expect(retriedSend).toMatchObject({ isNew: false, message: { id: firstId, body: null } });
    expect(await db.select().from(messages).where(eq(messages.id, firstId))).toEqual([]);
  });

  it("uses the latest tombstone as the boundary if a legacy inbox pointer is missing", async () => {
    await db.insert(conversations).values({
      id: fallbackConversationId,
      kind: "GROUP",
      title: "Legacy pointer",
      creatorId: senderId,
    });
    await db.insert(conversationParticipants).values({
      conversationId: fallbackConversationId,
      userId: senderId,
      role: "ADMIN",
      historyBoundaryWasEmpty: true,
    });
    const old = await messageRepo.createMessageWithConversationUpdate({
      conversationId: fallbackConversationId,
      senderId,
      body: "old secret",
      clientMsgId: uuidv7(),
    });
    await messageRepo.softDelete(old.message.id, senderId);
    await db
      .update(conversations)
      .set({ lastMessageId: null, lastMessageAt: null })
      .where(eq(conversations.id, fallbackConversationId));

    await conversationRepo.addGroupMembers(fallbackConversationId, senderId, [fallbackMemberId]);
    const [membership] = await db
      .select()
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, fallbackConversationId),
          eq(conversationParticipants.userId, fallbackMemberId),
        ),
      );
    expect(membership?.historyBoundaryMessageId).toBe(old.message.id);
    expect(
      (await messageRepo.findTimeline(fallbackConversationId, fallbackMemberId)).items,
    ).toEqual([]);
  });

  it("deletes attachment metadata and queues durable R2 cleanup", async () => {
    const objectKey = `chat/${conversationId}/${senderId}/${uuidv7()}`;
    const created = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "IMAGE",
      clientMsgId: uuidv7(),
      attachments: [
        {
          bucket: "test-bucket",
          objectKey,
          kind: "IMAGE",
          fileName: "x.png",
          mimeType: "image/png",
          sizeBytes: 4,
        },
      ],
    });
    expect(created.message.attachments).toHaveLength(1);
    await messageRepo.softDelete(created.message.id, senderId);
    expect(
      await db
        .select()
        .from(messageAttachments)
        .where(eq(messageAttachments.messageId, created.message.id)),
    ).toEqual([]);
    expect(await db.select().from(messages).where(eq(messages.id, created.message.id))).toEqual([]);
    expect(
      await db
        .select()
        .from(messageCleanupJobs)
        .where(
          and(
            eq(messageCleanupJobs.bucket, "test-bucket"),
            eq(messageCleanupJobs.objectKey, objectKey),
          ),
        ),
    ).toMatchObject([{ purpose: "REVOKE", status: "PENDING" }]);
    expect(
      (await messageRepo.findTimeline(conversationId, senderId)).items.find(
        (m) => m.id === created.message.id,
      )?.attachments,
    ).toEqual([]);
    const inbox = await conversationRepo.findById(conversationId, senderId);
    expect(inbox?.lastMessagePreview).toBe(MESSAGE_REVOKED_PREVIEW_TOKEN);
    expect(inbox?.lastMessageSenderId).toBe(senderId);
  });

  it("converts legacy soft-deleted rows without restoring content on send retry", async () => {
    const clientMsgId = uuidv7();
    const objectKey = `chat/${conversationId}/${senderId}/${uuidv7()}`;
    const legacy = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      clientMsgId,
      attachments: [
        {
          bucket: "test-bucket",
          objectKey,
          kind: "FILE",
          fileName: "old.txt",
          mimeType: "text/plain",
          sizeBytes: 3,
        },
      ],
    });
    await db
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(eq(messages.id, legacy.message.id));
    expect(await messageRepo.backfillLegacyRevocations(100)).toBeGreaterThan(0);
    expect(await db.select().from(messages).where(eq(messages.id, legacy.message.id))).toEqual([]);
    expect(
      (
        await db.select().from(messageTombstones).where(eq(messageTombstones.id, legacy.message.id))
      )[0],
    ).toMatchObject({ clientMsgId, contentCategory: "ATTACHMENT" });
    expect(
      (
        await db
          .select()
          .from(messageCleanupJobs)
          .where(eq(messageCleanupJobs.objectKey, objectKey))
      )[0],
    ).toMatchObject({ purpose: "REVOKE", status: "PENDING" });
    const retry = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      clientMsgId,
    });
    expect(retry).toMatchObject({ isNew: false, message: { id: legacy.message.id, body: null } });
  });

  it("isolates a legacy shared object so revoking its source cannot remove a valid copy", async () => {
    const sourceKey = `chat/${conversationId}/${senderId}/legacy-${uuidv7()}`;
    const destinationKey = `chat/${conversationId}/${senderId}/shared-backfill/${uuidv7()}`;
    const first = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      clientMsgId: uuidv7(),
    });
    const second = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      clientMsgId: uuidv7(),
    });
    await db.insert(messageAttachments).values(
      [first.message.id, second.message.id].map((messageId) => ({
        messageId,
        kind: "FILE" as const,
        bucket: "test-bucket",
        objectKey: sourceKey,
        fileName: "shared.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
      })),
    );
    const refs = await messageRepo.findSharedAttachmentReferences(2147483647);
    const ref = refs.find((item) => item.bucket === "test-bucket" && item.objectKey === sourceKey);
    expect(ref).toBeDefined();
    await messageRepo.queueCleanupCandidates("test-bucket", [destinationKey]);
    expect(
      await messageRepo.replaceSharedAttachmentKey(
        ref!.id,
        "test-bucket",
        sourceKey,
        destinationKey,
      ),
    ).toBe(true);
    const remainingRefs = await messageRepo.findSharedAttachmentReferences(2147483647);
    expect(
      remainingRefs.filter(
        (item) =>
          item.bucket === "test-bucket" && [sourceKey, destinationKey].includes(item.objectKey),
      ),
    ).toEqual([]);
    const [sourceAttachment] = await db
      .select()
      .from(messageAttachments)
      .where(eq(messageAttachments.objectKey, sourceKey));
    const [copyAttachment] = await db
      .select()
      .from(messageAttachments)
      .where(eq(messageAttachments.objectKey, destinationKey));
    expect(sourceAttachment).toBeDefined();
    expect(copyAttachment).toBeDefined();
    await messageRepo.softDelete(sourceAttachment!.messageId, senderId);
    expect(await messageRepo.hasLiveObjectReference("test-bucket", sourceKey)).toBe(false);
    expect(await messageRepo.hasLiveObjectReference("test-bucket", destinationKey)).toBe(true);
  });

  it("retries object deletion and finishes only after HEAD confirms it is gone", async () => {
    const objectKey = `chat/${conversationId}/${senderId}/${uuidv7()}`;
    const created = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "FILE",
      clientMsgId: uuidv7(),
      attachments: [
        {
          bucket: "test-bucket",
          objectKey,
          kind: "FILE",
          fileName: "x.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
    });
    await messageRepo.softDelete(created.message.id, senderId);
    const [job] = await db
      .select()
      .from(messageCleanupJobs)
      .where(eq(messageCleanupJobs.objectKey, objectKey));
    expect(job).toBeDefined();
    await db
      .update(messageCleanupJobs)
      .set({ notBefore: new Date(0) })
      .where(eq(messageCleanupJobs.id, job!.id));

    let exists = true;
    let failOnce = true;
    const storage = {
      getBucket: () => "test-bucket",
      headObject: async (key: string) =>
        key === objectKey && exists ? { contentLength: 4, contentType: "text/plain" } : null,
      deleteObjects: async (keys: string[]) => {
        if (failOnce) {
          failOnce = false;
          return { deleted: [], failed: keys };
        }
        exists = false;
        return { deleted: keys, failed: [] };
      },
    } as unknown as StorageService;
    const worker = new MessageCleanupService(messageRepo, storage);
    await worker.tick();
    expect(
      (await db.select().from(messageCleanupJobs).where(eq(messageCleanupJobs.id, job!.id)))[0]
        ?.status,
    ).toBe("FAILED");
    await db
      .update(messageCleanupJobs)
      .set({ notBefore: new Date(0) })
      .where(eq(messageCleanupJobs.id, job!.id));
    await worker.tick();
    expect(exists).toBe(false);
    expect(
      (await db.select().from(messageCleanupJobs).where(eq(messageCleanupJobs.id, job!.id)))[0]
        ?.status,
    ).toBe("COMPLETE");
  });
});
