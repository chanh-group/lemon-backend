import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/configs/schema.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import {
  messageAttachments,
  messageTombstones,
  messages,
} from "../../src/domain/message/schema.js";
import { users } from "../../src/domain/user/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(!databaseUrl)("timeline snapshot with PostgreSQL", () => {
  const removeApplicationName = `timeline-remove-${uuidv7()}`;
  const pool = new Pool({ connectionString: databaseUrl });
  const removerPool = new Pool({
    connectionString: databaseUrl,
    application_name: removeApplicationName,
  });
  const db = drizzle(pool, { schema });
  const removerDb = drizzle(removerPool, { schema });
  const senderId = uuidv7();
  const memberId = uuidv7();
  const conversationId = uuidv7();
  const messageId = uuidv7();
  const attachmentKey = `timeline-snapshot/${messageId}.png`;
  const previousRevocationFlags = [
    ["MESSAGE_HARD_REVOKE_ENABLED", process.env["MESSAGE_HARD_REVOKE_ENABLED"]],
    ["MESSAGE_COPY_ON_FORWARD_ENABLED", process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"]],
    ["MESSAGE_SHARED_KEYS_VERIFIED", process.env["MESSAGE_SHARED_KEYS_VERIFIED"]],
  ] as const;
  const firstRaceOperations: Promise<unknown>[] = [];
  const feedRead = deferred();
  const finishTimeline = deferred();
  const gatedDb = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "transaction") {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      const transaction = Reflect.get(target, property, target) as (...args: unknown[]) => unknown;
      return (callback: (tx: unknown) => unknown, config?: unknown) =>
        Reflect.apply(transaction, target, [
          (tx: unknown) => {
            const gatedTx = new Proxy(tx as object, {
              get(inner, key, txReceiver) {
                const value = Reflect.get(inner, key, txReceiver);
                if (key !== "execute") {
                  return typeof value === "function" ? value.bind(inner) : value;
                }
                return async (...args: unknown[]) => {
                  const result = await Reflect.apply(value, inner, args);
                  if (!feedWasRead) {
                    feedWasRead = true;
                    feedRead.resolve();
                    await finishTimeline.promise;
                  }
                  return result;
                };
              },
            });
            return Reflect.apply(callback, undefined, [gatedTx]);
          },
          config,
        ]);
    },
  }) as typeof db;
  let feedWasRead = false;
  const timelineRepo = new MessagePgRepository(gatedDb);
  const revokeRepo = new MessagePgRepository(db);
  const removerRepo = new ConversationPgRepository(removerDb);

  beforeAll(async () => {
    process.env["MESSAGE_HARD_REVOKE_ENABLED"] = "true";
    process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = "true";
    process.env["MESSAGE_SHARED_KEYS_VERIFIED"] = "true";
    await db.insert(users).values([
      {
        id: senderId,
        email: `${senderId}@example.test`,
        username: `u${senderId.replaceAll("-", "").slice(-18)}`,
        fullName: "Snapshot Sender",
      },
      {
        id: memberId,
        email: `${memberId}@example.test`,
        username: `u${memberId.replaceAll("-", "").slice(-18)}`,
        fullName: "Snapshot Member",
      },
    ]);
    await db.insert(conversations).values({
      id: conversationId,
      kind: "GROUP",
      title: "Timeline snapshot",
      creatorId: senderId,
    });
    await db.insert(conversationParticipants).values([
      { conversationId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
      { conversationId, userId: memberId, role: "MEMBER", historyBoundaryWasEmpty: true },
    ]);
    await db.insert(messages).values({
      id: messageId,
      conversationId,
      senderId,
      body: "visible before revoke",
    });
    await db.insert(messageAttachments).values({
      messageId,
      kind: "IMAGE",
      bucket: "test-bucket",
      objectKey: attachmentKey,
      fileName: "snapshot.png",
      mimeType: "image/png",
      sizeBytes: 123,
    });
  });

  afterAll(async () => {
    finishTimeline.resolve();
    await Promise.allSettled(firstRaceOperations);
    try {
      await db.delete(conversations).where(eq(conversations.id, conversationId));
      await db.delete(users).where(sql`${users.id} IN (${senderId}::uuid, ${memberId}::uuid)`);
    } finally {
      await Promise.allSettled([pool.end(), removerPool.end()]);
      for (const [name, value] of previousRevocationFlags) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("keeps page and details consistent while a message is revoked and membership is removed", async () => {
    let timeline: ReturnType<MessagePgRepository["findTimeline"]> | undefined;
    let revoke: ReturnType<MessagePgRepository["softDelete"]> | undefined;
    let removal: ReturnType<ConversationPgRepository["removeGroupMember"]> | undefined;

    try {
      timeline = timelineRepo.findTimeline(conversationId, memberId, undefined, 20);
      firstRaceOperations.push(timeline);
      await Promise.race([
        feedRead.promise,
        timeline.then(() => {
          throw new Error("timeline completed before its feed read was synchronized");
        }),
      ]);

      revoke = revokeRepo.softDelete(messageId, senderId);
      firstRaceOperations.push(revoke);
      await revoke;
      removal = removerRepo.removeGroupMember(conversationId, senderId, memberId);
      firstRaceOperations.push(removal);
      try {
        await expectRemovalToWait();
      } finally {
        finishTimeline.resolve();
      }

      const page = await timeline;
      await removal;
      expect(page).toMatchObject({ authorized: true, hasMore: false });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({
        id: messageId,
        body: "visible before revoke",
        deletedAt: null,
        attachments: [{ objectKey: attachmentKey, fileName: "snapshot.png", sizeBytes: 123 }],
      });
      expect(
        await db
          .select({ id: messageTombstones.id })
          .from(messageTombstones)
          .where(eq(messageTombstones.id, messageId)),
      ).toHaveLength(1);
      const [membership] = await db
        .select({ leftAt: conversationParticipants.leftAt })
        .from(conversationParticipants)
        .where(
          sql`${conversationParticipants.conversationId} = ${conversationId}::uuid AND ${conversationParticipants.userId} = ${memberId}::uuid`,
        );
      expect(membership?.leftAt).not.toBeNull();
    } finally {
      finishTimeline.resolve();
      await Promise.allSettled(firstRaceOperations);
    }
  });

  it("retries after a membership-removal serialization race and returns unauthorized", async () => {
    const timelineApplicationName = `timeline-retry-${uuidv7()}`;
    const timelinePool = new Pool({
      connectionString: databaseUrl,
      application_name: timelineApplicationName,
    });
    const timelineDb = drizzle(timelinePool, { schema });
    const retryMemberId = uuidv7();
    const retrySenderId = uuidv7();
    const retryConversationId = uuidv7();
    const removeLocked = deferred();
    const commitRemoval = deferred();
    let transactionAttempts = 0;
    let removal: Promise<void> | undefined;
    let timeline: ReturnType<MessagePgRepository["findTimeline"]> | undefined;

    const countedDb = new Proxy(timelineDb, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property === "transaction") {
          return (...args: unknown[]) => {
            transactionAttempts += 1;
            return Reflect.apply(value, target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof timelineDb;

    try {
      await db.insert(users).values([
        {
          id: retrySenderId,
          email: `${retrySenderId}@example.test`,
          username: `u${retrySenderId.replaceAll("-", "").slice(-18)}`,
          fullName: "Retry Sender",
        },
        {
          id: retryMemberId,
          email: `${retryMemberId}@example.test`,
          username: `u${retryMemberId.replaceAll("-", "").slice(-18)}`,
          fullName: "Retry Member",
        },
      ]);
      await db.insert(conversations).values({
        id: retryConversationId,
        kind: "GROUP",
        title: "Timeline retry race",
        creatorId: retrySenderId,
      });
      await db.insert(conversationParticipants).values([
        {
          conversationId: retryConversationId,
          userId: retrySenderId,
          role: "ADMIN",
          historyBoundaryWasEmpty: true,
        },
        {
          conversationId: retryConversationId,
          userId: retryMemberId,
          role: "MEMBER",
          historyBoundaryWasEmpty: true,
        },
      ]);

      removal = removerDb.transaction(async (tx) => {
        await tx
          .update(conversationParticipants)
          .set({ leftAt: sql`clock_timestamp()` })
          .where(
            sql`${conversationParticipants.conversationId} = ${retryConversationId}::uuid AND ${conversationParticipants.userId} = ${retryMemberId}::uuid`,
          );
        removeLocked.resolve();
        await commitRemoval.promise;
      });
      await removeLocked.promise;

      timeline = new MessagePgRepository(countedDb).findTimeline(
        retryConversationId,
        retryMemberId,
        undefined,
        20,
      );
      try {
        await expectLockWait(timelineApplicationName);
      } finally {
        commitRemoval.resolve();
      }

      await removal;
      await expect(timeline).resolves.toMatchObject({
        items: [],
        hasMore: false,
        authorized: false,
      });
      expect(transactionAttempts).toBe(2);
    } finally {
      commitRemoval.resolve();
      await removal?.catch(() => undefined);
      await timeline?.catch(() => undefined);
      await db.delete(conversations).where(eq(conversations.id, retryConversationId));
      await db
        .delete(users)
        .where(sql`${users.id} IN (${retrySenderId}::uuid, ${retryMemberId}::uuid)`);
      await timelinePool.end();
    }
  });

  async function expectLockWait(applicationName: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await pool.query<{ waiting: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock') AS waiting",
        [applicationName],
      );
      if (result.rows[0]?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("timeline query did not wait on the locked membership row");
  }

  async function expectRemovalToWait() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await pool.query<{ waiting: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock') AS waiting",
        [removeApplicationName],
      );
      if (result.rows[0]?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("membership removal did not block on the timeline membership lock");
  }
});
