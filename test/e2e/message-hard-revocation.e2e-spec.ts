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
import { MESSAGE_REVOKED_PREVIEW_TOKEN } from "../../src/domain/message/constants.js";
import {
  messageAttachments,
  messageCleanupJobs,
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
  const [senderId, memberId, lateMemberId] = [uuidv7(), uuidv7(), uuidv7()];
  const conversationId = uuidv7();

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
    await db.delete(conversations).where(eq(conversations.id, conversationId));
    await db
      .delete(users)
      .where(sql`${users.id} IN (${senderId}::uuid, ${memberId}::uuid, ${lateMemberId}::uuid)`);
    await pool.end();
    delete process.env["MESSAGE_HARD_REVOKE_ENABLED"];
    delete process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"];
    delete process.env["MESSAGE_SHARED_KEYS_VERIFIED"];
  });

  it("keeps a minimal tombstone, preserves per-user hiding and group boundary", async () => {
    const first = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "private before join",
      clientMsgId: uuidv7(),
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
    expect((await messageRepo.softDelete(firstId, senderId))?.id).toBe(firstId);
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
