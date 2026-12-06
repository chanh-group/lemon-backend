import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../src/configs/schema.js";
import type { DrizzleDb } from "../../src/configs/database.js";
import { conversationParticipants, conversations } from "../../src/domain/conversation/schema.js";
import {
  messageHiddenForUsers,
  messageTombstones,
  messages,
} from "../../src/domain/message/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { users } from "../../src/domain/user/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("hide for user racing hard revoke on PostgreSQL", () => {
  let pool: Pool;
  let revokePool: Pool;
  let hidePool: Pool;
  let lockPool: Pool;
  let db: DrizzleDb;
  const pools: Pool[] = [];
  let revokeRepo: MessagePgRepository;
  let hideRepo: MessagePgRepository;
  const senderId = uuidv7();
  const viewerId = uuidv7();
  const conversationId = uuidv7();
  const messageId = uuidv7();
  const previousRevokeEnabled = process.env["MESSAGE_HARD_REVOKE_ENABLED"];
  const previousCopyOnForwardEnabled = process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"];
  const previousSharedKeysVerified = process.env["MESSAGE_SHARED_KEYS_VERIFIED"];

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    pools.push(pool);
    revokePool = new Pool({ connectionString: databaseUrl, application_name: "issue80_revoke" });
    pools.push(revokePool);
    hidePool = new Pool({ connectionString: databaseUrl, application_name: "issue80_hide" });
    pools.push(hidePool);
    lockPool = new Pool({ connectionString: databaseUrl, application_name: "issue80_lock" });
    pools.push(lockPool);
    db = drizzle(pool, { schema });
    revokeRepo = new MessagePgRepository(drizzle(revokePool, { schema }));
    hideRepo = new MessagePgRepository(drizzle(hidePool, { schema }));
    process.env["MESSAGE_HARD_REVOKE_ENABLED"] = "true";
    process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = "true";
    process.env["MESSAGE_SHARED_KEYS_VERIFIED"] = "true";

    await db.insert(users).values([
      {
        id: senderId,
        email: `${senderId}@example.test`,
        username: `u${senderId.replaceAll("-", "").slice(-18)}`,
        fullName: "Race Sender",
      },
      {
        id: viewerId,
        email: `${viewerId}@example.test`,
        username: `u${viewerId.replaceAll("-", "").slice(-18)}`,
        fullName: "Race Viewer",
      },
    ]);
    await db.insert(conversations).values({
      id: conversationId,
      kind: "GROUP",
      title: "Hide/revoke race",
      creatorId: senderId,
    });
    await db.insert(conversationParticipants).values([
      { conversationId, userId: senderId, role: "ADMIN", historyBoundaryWasEmpty: true },
      { conversationId, userId: viewerId, historyBoundaryWasEmpty: true },
    ]);
    await db.insert(messages).values({
      id: messageId,
      conversationId,
      senderId,
      kind: "TEXT",
      body: "message to revoke",
    });
  });

  afterAll(async () => {
    try {
      if (pools.length > 0) {
        await db.delete(conversations).where(eq(conversations.id, conversationId));
        await db.delete(users).where(sql`${users.id} IN (${senderId}::uuid, ${viewerId}::uuid)`);
      }
    } finally {
      try {
        await Promise.allSettled(pools.map((databasePool) => databasePool.end()));
      } finally {
        if (previousRevokeEnabled === undefined) delete process.env["MESSAGE_HARD_REVOKE_ENABLED"];
        else process.env["MESSAGE_HARD_REVOKE_ENABLED"] = previousRevokeEnabled;
        if (previousCopyOnForwardEnabled === undefined)
          delete process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"];
        else process.env["MESSAGE_COPY_ON_FORWARD_ENABLED"] = previousCopyOnForwardEnabled;
        if (previousSharedKeysVerified === undefined)
          delete process.env["MESSAGE_SHARED_KEYS_VERIFIED"];
        else process.env["MESSAGE_SHARED_KEYS_VERIFIED"] = previousSharedKeysVerified;
      }
    }
  });

  it("hides the tombstone when hideForUser waits behind a hard revoke", async () => {
    const lockClient = await lockPool.connect();
    let revoke: Promise<unknown> | undefined;
    let hide: Promise<unknown> | undefined;
    let transactionOpen = false;

    try {
      await lockClient.query("BEGIN");
      transactionOpen = true;
      const { rows: lockRows } = await lockClient.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      const blockerPid = lockRows[0]!.pid;
      await lockClient.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [
        conversationId,
      ]);

      revoke = revokeRepo.softDelete(messageId, senderId);
      const revokePid = await waitForBlockedQuery(revokePool, "issue80_revoke", blockerPid);
      hide = hideRepo.hideForUser(messageId, viewerId);
      // The queued hide waits on the revoke session, which is waiting on the lock holder.
      await waitForBlockedQuery(hidePool, "issue80_hide", revokePid);

      await lockClient.query("COMMIT");
      transactionOpen = false;
      const [revoked, hidden] = await Promise.all([revoke, hide]);
      expect(revoked).toMatchObject({ id: messageId });
      expect(hidden).toMatchObject({ conversationId, inserted: true });

      const tombstoneRows = await db
        .select({ id: messageTombstones.id })
        .from(messageTombstones)
        .where(eq(messageTombstones.id, messageId));
      const liveRows = await db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.id, messageId));
      const hiddenRows = await db
        .select({
          messageId: messageHiddenForUsers.messageId,
          userId: messageHiddenForUsers.userId,
        })
        .from(messageHiddenForUsers)
        .where(
          and(
            eq(messageHiddenForUsers.messageId, messageId),
            eq(messageHiddenForUsers.userId, viewerId),
          ),
        );
      expect(tombstoneRows).toEqual([{ id: messageId }]);
      expect(liveRows).toEqual([]);
      expect(hiddenRows).toEqual([{ messageId, userId: viewerId }]);
      expect(
        (await hideRepo.findTimeline(conversationId, viewerId)).items.map(({ id }) => id),
      ).not.toContain(messageId);
    } finally {
      try {
        if (transactionOpen) {
          await lockClient.query("ROLLBACK");
          transactionOpen = false;
        }
      } finally {
        try {
          lockClient.release(
            transactionOpen
              ? new Error("Failed to close conversation lock transaction")
              : undefined,
          );
        } finally {
          await Promise.allSettled([revoke, hide].filter((promise) => promise !== undefined));
        }
      }
    }
  });

  it("keeps a committed hide when the message is revoked afterwards", async () => {
    const hiddenMessageId = uuidv7();
    await db.insert(messages).values({
      id: hiddenMessageId,
      conversationId,
      senderId,
      kind: "TEXT",
      body: "hidden before revoke",
    });

    await expect(hideRepo.hideForUser(hiddenMessageId, viewerId)).resolves.toMatchObject({
      conversationId,
      inserted: true,
    });
    await expect(revokeRepo.softDelete(hiddenMessageId, senderId)).resolves.toMatchObject({
      id: hiddenMessageId,
    });

    // The hide row must survive the live→tombstone swap: it has no FK cascade
    // to messages on purpose, or the tombstone would resurface for the hider.
    const hiddenRows = await db
      .select({ messageId: messageHiddenForUsers.messageId })
      .from(messageHiddenForUsers)
      .where(
        and(
          eq(messageHiddenForUsers.messageId, hiddenMessageId),
          eq(messageHiddenForUsers.userId, viewerId),
        ),
      );
    expect(hiddenRows).toEqual([{ messageId: hiddenMessageId }]);
    expect(
      (await hideRepo.findTimeline(conversationId, viewerId)).items.map(({ id }) => id),
    ).not.toContain(hiddenMessageId);
  });

  async function waitForBlockedQuery(
    operationPool: Pool,
    applicationName: string,
    blockerPid: number,
  ): Promise<number> {
    await vi.waitFor(
      async () => {
        const { rows } = await operationPool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND $2 = ANY(pg_blocking_pids(pid))",
          [applicationName, blockerPid],
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 3_000, interval: 20 },
    );
    const { rows } = await operationPool.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND $2 = ANY(pg_blocking_pids(pid))",
      [applicationName, blockerPid],
    );
    return rows[0]!.pid;
  }
});
