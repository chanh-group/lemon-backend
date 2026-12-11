import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CONTACT_PAIR_LOCK_NAMESPACE } from "../../src/domain/friend/constants.js";
import { Pool, type PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import * as schema from "../../src/configs/schema.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import * as cleanup from "../../src/domain/message/cleanup.pg.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("message write ordering on PostgreSQL", () => {
  const pool = new Pool({ connectionString: url });
  const workerPool = new Pool({ connectionString: url, application_name: "issue89_worker" });
  const db = drizzle(pool, { schema });
  const repo = new MessagePgRepository(db);
  const worker = new MessagePgRepository(drizzle(workerPool, { schema }));
  const owner = uuid(),
    viewer = uuid(),
    group = uuid(),
    otherGroup = uuid(),
    direct = uuid();
  const [low, high] = [owner, viewer].sort();
  const jobs: string[] = [];
  const flagNames = [
    "MESSAGE_HARD_REVOKE_ENABLED",
    "MESSAGE_COPY_ON_FORWARD_ENABLED",
    "MESSAGE_SHARED_KEYS_VERIFIED",
  ] as const;
  const originalFlags = flagNames.map((name) => process.env[name]);
  type Outcome = { value?: unknown; error?: unknown };
  const settle = (task: Promise<unknown>): Promise<Outcome> =>
    task.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

  beforeAll(async () => {
    for (const name of flagNames) process.env[name] = "true";
    await db.insert(schema.users).values(
      [owner, viewer].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `u${id.replaceAll("-", "").slice(-18)}`,
        fullName: "Lock fixture",
      })),
    );
    await db.insert(schema.conversations).values([
      { id: group, kind: "GROUP", title: "Locks" },
      { id: otherGroup, kind: "GROUP", title: "Independent" },
      { id: direct, kind: "DIRECT", directKey: `${low}:${high}` },
    ]);
    await db.insert(schema.conversationParticipants).values(
      [group, otherGroup, direct].flatMap((conversationId) =>
        [owner, viewer].map((userId) => ({
          conversationId,
          userId,
          historyBoundaryWasEmpty: true,
        })),
      ),
    );
    await db.insert(schema.friendships).values({
      requesterId: owner,
      addresseeId: viewer,
      userLow: low!,
      userHigh: high!,
      status: "ACCEPTED",
    });
  });

  afterAll(async () => {
    try {
      if (jobs.length)
        await db
          .delete(schema.messageCleanupJobs)
          .where(inArray(schema.messageCleanupJobs.objectKey, jobs));
      await db
        .delete(schema.conversations)
        .where(inArray(schema.conversations.id, [group, otherGroup, direct]));
      await db.delete(schema.users).where(inArray(schema.users.id, [owner, viewer]));
    } finally {
      flagNames.forEach((name, index) => {
        if (originalFlags[index] === undefined) delete process.env[name];
        else process.env[name] = originalFlags[index];
      });
      await Promise.all([pool.end(), workerPool.end()]);
    }
  });

  const message = async (conversationId = group) =>
    (
      await repo.createMessageWithConversationUpdate({
        conversationId,
        senderId: owner,
        body: "original",
        clientMsgId: uuid(),
      })
    ).message;

  async function blocked(
    conversationId: string,
    task: () => Promise<unknown>,
    change: (client: PoolClient) => Promise<unknown>,
    lockPair = false,
  ): Promise<Outcome> {
    const client = await pool.connect();
    let open = false,
      pending: Promise<Outcome> | undefined;
    try {
      await client.query("BEGIN");
      open = true;
      if (lockPair)
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          CONTACT_PAIR_LOCK_NAMESPACE + `${low}:${high}`,
        ]);
      await client.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [conversationId]);
      pending = settle(task());
      await vi.waitFor(
        async () => {
          const result = await pool.query<{ waiting: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'issue89_worker' AND wait_event_type = 'Lock') AS waiting",
          );
          expect(result.rows[0]!.waiting).toBe(true);
        },
        { timeout: 5000, interval: 20 },
      );
      await change(client);
      await client.query("COMMIT");
      open = false;
      return await pending;
    } finally {
      try {
        if (open) await client.query("ROLLBACK");
      } finally {
        client.release();
        if (pending) await pending;
      }
    }
  }

  const tombstone = async (client: PoolClient, id: string) => {
    await client.query(
      "INSERT INTO message_tombstones (id, conversation_id, sender_id, kind, client_msg_id, content_category, created_at, deleted_at) SELECT id, conversation_id, sender_id, kind, client_msg_id, 'MESSAGE', created_at, now() FROM messages WHERE id = $1",
      [id],
    );
    await client.query("DELETE FROM messages WHERE id = $1", [id]);
  };

  it("hides the current tombstone after waiting for a live-to-tombstone replacement", async () => {
    const m = await message();
    const result = await blocked(
      group,
      () => worker.hideForUser(m.id, viewer),
      (client) => tombstone(client, m.id),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ inserted: true });
    expect((await repo.findTimeline(group, viewer)).items.some(({ id }) => id === m.id)).toBe(
      false,
    );
  });

  it.each(["hide", "revoke"])("rechecks a reaction after waiting behind %s", async (action) => {
    const m = await message();
    const result = await blocked(
      group,
      () => worker.reactMessage(viewer, m.id, "❤️"),
      (client) =>
        action === "revoke"
          ? tombstone(client, m.id)
          : client.query(
              "INSERT INTO message_hidden_for_users (message_id, user_id) VALUES ($1, $2)",
              [m.id, viewer],
            ),
    );
    expect(result.error).toMatchObject({ code: "MESSAGE_NOT_FOUND" });
    expect(
      await db
        .select({ id: schema.messageReactions.messageId })
        .from(schema.messageReactions)
        .where(eq(schema.messageReactions.messageId, m.id)),
    ).toEqual([]);
  });

  it("does not restore body when edit waits behind hard revoke", async () => {
    const m = await message();
    const result = await blocked(
      group,
      () => worker.updateBody(m.id, owner, "restored"),
      (client) => tombstone(client, m.id),
    );
    expect(result.value).toBeNull();
    expect(await repo.findById(m.id)).toMatchObject({ body: null, deletedAt: expect.any(Date) });
  });

  it.each(["edit", "hide", "reaction"])(
    "rechecks membership after %s waits for a removed participant",
    async (action) => {
      const m = await message();
      const actor = action === "edit" ? owner : viewer;
      try {
        const result = await blocked(
          group,
          () =>
            action === "edit"
              ? worker.updateBody(m.id, actor, "changed")
              : action === "hide"
                ? worker.hideForUser(m.id, actor)
                : worker.reactMessage(actor, m.id, "❤️"),
          (client) =>
            client.query(
              "UPDATE conversation_participants SET left_at = now() WHERE conversation_id = $1 AND user_id = $2",
              [group, actor],
            ),
        );
        if (action === "edit") expect(result.value).toBeNull();
        else
          expect(result.error).toMatchObject({
            code: action === "hide" ? "MESSAGE_NOT_FOUND" : "NOT_PARTICIPANT",
          });
      } finally {
        await pool.query(
          "UPDATE conversation_participants SET left_at = NULL WHERE conversation_id = $1 AND user_id = $2",
          [group, actor],
        );
      }
    },
  );

  it.each(["edit", "soft-revoke", "hard-revoke"])(
    "blocks %s after the history boundary advances while waiting",
    async (action) => {
      const m = await message();
      const previous = process.env.MESSAGE_HARD_REVOKE_ENABLED;
      process.env.MESSAGE_HARD_REVOKE_ENABLED = action === "soft-revoke" ? "false" : "true";
      try {
        const result = await blocked(
          group,
          () =>
            action === "edit"
              ? worker.updateBody(m.id, owner, "invisible edit")
              : worker.softDelete(m.id, owner),
          (client) =>
            client.query(
              "UPDATE conversation_participants SET history_boundary_message_id = $1, history_boundary_created_at = (SELECT created_at FROM messages WHERE id = $1), history_boundary_was_empty = false WHERE conversation_id = $2 AND user_id = $3",
              [m.id, group, owner],
            ),
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toBeNull();
        expect(await repo.findById(m.id)).toMatchObject({ body: "original", deletedAt: null });
      } finally {
        await pool.query(
          "UPDATE conversation_participants SET history_boundary_message_id = NULL, history_boundary_created_at = NULL, history_boundary_was_empty = true WHERE conversation_id = $1 AND user_id = $2",
          [group, owner],
        );
        if (previous === undefined) delete process.env.MESSAGE_HARD_REVOKE_ENABLED;
        else process.env.MESSAGE_HARD_REVOKE_ENABLED = previous;
      }
    },
  );

  it.each(["edit", "soft-revoke", "hard-revoke"])(
    "blocks %s after a private hide commits while waiting",
    async (action) => {
      const m = await message();
      const previous = process.env.MESSAGE_HARD_REVOKE_ENABLED;
      process.env.MESSAGE_HARD_REVOKE_ENABLED = action === "soft-revoke" ? "false" : "true";
      try {
        const result = await blocked(
          group,
          () =>
            action === "edit"
              ? worker.updateBody(m.id, owner, "hidden edit")
              : worker.softDelete(m.id, owner),
          (client) =>
            client.query(
              "INSERT INTO message_hidden_for_users (message_id, user_id) VALUES ($1, $2)",
              [m.id, owner],
            ),
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toBeNull();
        expect(await repo.resolveWriteMiss(m.id, owner, group)).toBeNull();
        expect(await repo.findById(m.id)).toMatchObject({ body: "original", deletedAt: null });
      } finally {
        if (previous === undefined) delete process.env.MESSAGE_HARD_REVOKE_ENABLED;
        else process.env.MESSAGE_HARD_REVOKE_ENABLED = previous;
      }
    },
  );

  it("keeps revoked client-message retries metadata-only", async () => {
    const m = await message();
    await repo.softDelete(m.id, owner);
    const retry = await repo.createMessageWithConversationUpdate({
      conversationId: group,
      senderId: owner,
      clientMsgId: m.clientMsgId!,
      body: "retry content",
    });
    expect(retry).toMatchObject({
      isNew: false,
      message: { id: m.id, body: null, deletedAt: expect.any(Date) },
    });
  });

  it("serializes reactions without losing aggregate or sync revisions", async () => {
    const a = await message(),
      b = await message(),
      c = await message();
    const before = await pool.query<{ revision: string }>(
      "SELECT revision::text FROM message_sync_heads WHERE conversation_id = $1",
      [group],
    );
    await Promise.all([
      worker.reactMessage(owner, a.id, "❤️"),
      worker.reactMessage(viewer, a.id, "👍"),
    ]);
    expect(
      (
        await db
          .select({ userId: schema.messageReactions.userId })
          .from(schema.messageReactions)
          .where(eq(schema.messageReactions.messageId, a.id))
      )
        .map(({ userId }) => userId)
        .sort(),
    ).toEqual([owner, viewer].sort());
    await Promise.all([
      worker.reactMessage(owner, b.id, "🔥"),
      worker.reactMessage(viewer, c.id, "😆"),
    ]);
    const after = await pool.query<{ revision: string }>(
      "SELECT revision::text FROM message_sync_heads WHERE conversation_id = $1",
      [group],
    );
    expect(BigInt(after.rows[0]!.revision)).toBe(BigInt(before.rows[0]!.revision) + 4n);
  });

  it("rechecks direct friendship after waiting for a block", async () => {
    const m = await message(direct);
    try {
      const result = await blocked(
        direct,
        () => worker.reactMessage(viewer, m.id, "❤️"),
        (client) =>
          client.query(
            "UPDATE friendships SET status = 'BLOCKED' WHERE user_low = $1 AND user_high = $2",
            [low, high],
          ),
        true,
      );
      expect(result.error).toMatchObject({ code: "CONTACT_UNAVAILABLE" });
    } finally {
      await pool.query(
        "UPDATE friendships SET status = 'ACCEPTED' WHERE user_low = $1 AND user_high = $2",
        [low, high],
      );
    }
  });

  it("keeps different conversations independent while one is locked", async () => {
    const a = await message(),
      b = await message(otherGroup);
    const client = await pool.connect();
    let pending: Promise<Outcome> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [group]);
      pending = settle(worker.updateBody(a.id, owner, "later"));
      const result = await Promise.race([
        worker.updateBody(b.id, owner, "independent"),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Independent write blocked")), 3000);
        }),
      ]);
      expect(result).toMatchObject({ body: "independent" });
    } finally {
      if (timer) clearTimeout(timer);
      await client.query("ROLLBACK");
      client.release();
      if (pending) await pending;
    }
  });

  it("claims distinct cleanup jobs and retries an expired lease", async () => {
    const keys = [uuid(), uuid()].map((id) => `issue89/${id}`);
    jobs.push(...keys);
    await cleanup.queueCleanupCandidates(db, "test-bucket", keys);
    await pool.query(
      "UPDATE message_cleanup_jobs SET not_before = '1970-01-01' WHERE object_key = ANY($1)",
      [keys],
    );
    const claims = (
      await Promise.all([cleanup.claimCleanupJobs(db, 1), cleanup.claimCleanupJobs(db, 1)])
    ).flat();
    expect(new Set(claims.map(({ id }) => id)).size).toBe(2);
    expect(claims.map(({ objectKey }) => objectKey).sort()).toEqual(keys.sort());
    await pool.query(
      "UPDATE message_cleanup_jobs SET lease_until = now() - interval '1 second' WHERE id = $1",
      [claims[0]!.id],
    );
    const [retried] = await cleanup.claimCleanupJobs(db, 1);
    expect(retried).toMatchObject({ id: claims[0]!.id, attempts: 2 });
    await cleanup.failCleanupJob(db, retried!.id, "transient");
    await cleanup.deferCleanupJob(db, claims[1]!.id);
    const result = await pool.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM message_cleanup_jobs WHERE object_key = ANY($1) ORDER BY status::text",
      [keys],
    );
    expect(result.rows).toEqual([
      { status: "FAILED", attempts: 2 },
      { status: "PENDING", attempts: 0 },
    ]);
  });
});
