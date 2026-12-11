import { afterAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import * as schema from "../../src/configs/schema.js";
import { RelationshipPgRepository } from "../../src/domain/friend/relationship.pg.js";
import { FriendPgRepository } from "../../src/domain/friend/pg.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { CallPgRepository } from "../../src/domain/call/pg.js";
import { DirectCallAccessPgRepository } from "../../src/domain/call/access.pg.js";
import { DirectCallCleanupPgRepository } from "../../src/domain/call/direct-cleanup.pg.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { backfillUserBlocks } from "../../src/domain/friend/backfill.pg.js";
import { canonicalPair } from "../../src/domain/shared.js";
import { CONTACT_PAIR_LOCK_NAMESPACE } from "../../src/domain/friend/policy.pg.js";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("Block/Unblock on PostgreSQL", () => {
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  const relationships = new RelationshipPgRepository(db);
  const messages = new MessagePgRepository(db);
  const calls = new CallPgRepository(db);
  const access = new DirectCallAccessPgRepository(db);
  const conversations = new ConversationPgRepository(db);
  const friends = new FriendPgRepository(db);
  const userIds: string[] = [],
    conversationIds: string[] = [],
    callIds: string[] = [];

  async function fixture() {
    const actor = uuid(),
      peer = uuid(),
      direct = uuid(),
      group = uuid();
    userIds.push(actor, peer);
    conversationIds.push(direct, group);
    await db.insert(schema.users).values(
      [actor, peer].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `b${id.replaceAll("-", "").slice(-18)}`,
        fullName: "Block fixture",
      })),
    );
    const [low, high] = canonicalPair(actor, peer);
    await db.insert(schema.conversations).values([
      { id: direct, kind: "DIRECT", directKey: `${low}:${high}` },
      { id: group, kind: "GROUP", title: "Common group" },
    ]);
    await db.insert(schema.conversationParticipants).values(
      [direct, group].flatMap((conversationId) =>
        [actor, peer].map((userId) => ({
          userId,
          conversationId,
          historyBoundaryWasEmpty: true,
        })),
      ),
    );
    await db.insert(schema.friendships).values({
      requesterId: actor,
      addresseeId: peer,
      userLow: low,
      userHigh: high,
      status: "ACCEPTED",
    });
    return { actor, peer, direct, group, low, high };
  }
  afterAll(async () => {
    try {
      if (callIds.length)
        await db
          .delete(schema.callCleanupJobs)
          .where(inArray(schema.callCleanupJobs.callId, callIds));
      if (conversationIds.length)
        await db
          .delete(schema.conversations)
          .where(inArray(schema.conversations.id, conversationIds));
      if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    } finally {
      await pool.end();
    }
  });

  it("preserves independent directions, idempotency and stale unblock ownership", async () => {
    const { actor, peer } = await fixture();
    const first = await relationships.block(actor, peer);
    const repeated = await relationships.block(actor, peer);
    expect(first.changed).toBe(true);
    expect(repeated.changed).toBe(false);
    expect(repeated.relationship.ownBlockId).toBe(first.relationship.ownBlockId);
    await relationships.block(peer, actor);
    const unblocked = await relationships.unblock(actor, peer, first.relationship.ownBlockId!);
    expect(unblocked.relationship.state).toBe("UNAVAILABLE");
    expect(unblocked.relationship.ownBlockId).toBeUndefined();
    const next = await relationships.block(actor, peer);
    await expect(
      relationships.unblock(actor, peer, first.relationship.ownBlockId!),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await relationships.snapshot(actor, peer)).ownBlockId).toBe(
      next.relationship.ownBlockId,
    );
    const peerBlock = (await relationships.snapshot(peer, actor)).ownBlockId!;
    await relationships.unblock(peer, actor, peerBlock);
    await relationships.unblock(actor, peer, next.relationship.ownBlockId!);
    expect((await relationships.snapshot(actor, peer)).state).toBe("NONE");
    expect(await friends.findByPair(actor, peer)).toBeNull();
  });

  it("normalizes UUID casing so mixed-case ids and expectedBlockId stay consistent", async () => {
    const { actor, peer } = await fixture();
    // Blocking with an uppercase peer id must still drop the friendship.
    const blocked = await relationships.block(actor, peer.toUpperCase());
    expect(blocked.changed).toBe(true);
    expect(blocked.relationship.state).toBe("BLOCKED_BY_ME");
    // Mixed-case ids and an uppercase expectedBlockId must not false-CONFLICT,
    // and the removed friendship must not be resurrected by the unblock.
    const unblocked = await relationships.unblock(
      actor.toUpperCase(),
      peer.toLowerCase(),
      blocked.relationship.ownBlockId!.toUpperCase(),
    );
    expect(unblocked.changed).toBe(true);
    expect((await relationships.snapshot(actor, peer)).state).toBe("NONE");
    expect(await friends.findByPair(actor, peer)).toBeNull();
  });

  it("blocks Direct send/edit/react while retaining history, own revoke and common-group writes", async () => {
    const { actor, peer, direct, group } = await fixture();
    const old = await messages.createMessageWithConversationUpdate({
      senderId: actor,
      conversationId: direct,
      body: "history",
      clientMsgId: uuid(),
    });
    await relationships.block(actor, peer);
    expect(
      (await messages.findTimeline(direct, actor)).items.some((row) => row.id === old.message.id),
    ).toBe(true);
    await expect(
      messages.createMessageWithConversationUpdate({
        senderId: actor,
        conversationId: direct,
        body: "forbidden",
      }),
    ).rejects.toMatchObject({ code: "CONTACT_UNAVAILABLE" });
    await expect(messages.updateBody(old.message.id, actor, "forbidden")).rejects.toMatchObject({
      code: "CONTACT_UNAVAILABLE",
    });
    await expect(messages.reactMessage(peer, old.message.id, "👍")).rejects.toMatchObject({
      code: "CONTACT_UNAVAILABLE",
    });
    const common = await messages.createMessageWithConversationUpdate({
      senderId: actor,
      conversationId: group,
      body: "allowed",
    });
    expect((await messages.reactMessage(peer, common.message.id, "👍")).reactions[0]!.count).toBe(
      1,
    );
    expect(await messages.softDelete(old.message.id, actor)).not.toBeNull();
    expect(await conversations.canEmitTyping(actor, direct)).toBe(false);
    expect(await conversations.canEmitTyping(actor, group)).toBe(true);
  });

  it.each(["RINGING", "ACCEPTED"] as const)(
    "terminates only the Direct %s call and persists owner-safe cleanup",
    async (status) => {
      const { actor, peer, direct, group } = await fixture();
      const call = await calls.createCall({
        callerId: actor,
        calleeId: peer,
        conversationId: direct,
        media: "VOICE",
        status,
      });
      callIds.push(call.id);
      if (status === "ACCEPTED")
        await db
          .update(schema.calls)
          .set({ answeredAt: new Date(Date.now() - 5000) })
          .where(eq(schema.calls.id, call.id));
      const [groupCall] = await db
        .insert(schema.calls)
        .values({
          conversationId: group,
          callerId: actor,
          kind: "GROUP",
          status: "GROUP_INIT",
          media: "VOICE",
        })
        .returning();
      const sign = vi.fn(async () => "local-token");
      expect(await access.authorizeToken(actor, call.id, sign)).toBe("local-token");
      const result = await relationships.block(peer, actor);
      expect(result.terminatedCalls).toHaveLength(1);
      const ended = (await calls.findById(call.id))!;
      expect(ended.status).toBe(status === "ACCEPTED" ? "COMPLETED" : "FAILED");
      expect(ended.endReason).toBe("CONTACT_UNAVAILABLE");
      expect(status === "ACCEPTED" ? ended.durationSecs! >= 5 : ended.durationSecs === 0).toBe(
        true,
      );
      await expect(access.authorizeToken(actor, call.id, sign)).rejects.toMatchObject({
        code: "CONTACT_UNAVAILABLE",
      });
      expect(sign).toHaveBeenCalledTimes(1);
      expect(
        (await db.select().from(schema.calls).where(eq(schema.calls.id, groupCall!.id)))[0]!.status,
      ).toBe("GROUP_INIT");
      const jobs = await db
        .select()
        .from(schema.callCleanupJobs)
        .where(eq(schema.callCleanupJobs.callId, call.id));
      expect(jobs.map((j) => j.operation).sort()).toEqual([
        "DELETE_ROOM",
        "RELEASE_LOCK",
        "RELEASE_LOCK",
      ]);
      await relationships.block(peer, actor);
      expect(
        await db.select().from(schema.messages).where(eq(schema.messages.callId, call.id)),
      ).toHaveLength(1);
      const cleanup = new DirectCallCleanupPgRepository(db),
        lease = uuid();
      const claimed = await cleanup.claim(lease);
      expect(claimed.some((job) => job.callId === call.id)).toBe(true);
      await cleanup.settle(
        uuid(),
        claimed.map((j) => j.id),
        [],
      );
      expect(
        await db
          .select()
          .from(schema.callCleanupJobs)
          .where(eq(schema.callCleanupJobs.callId, call.id)),
      ).toHaveLength(3);
      await cleanup.settle(
        lease,
        [],
        claimed.map((j) => j.id),
      );
    },
  );

  it("unblocks soft-deleted targets without exposing their profile and validates cursor strictly", async () => {
    const { actor, peer } = await fixture();
    const block = await relationships.block(actor, peer);
    await db
      .update(schema.users)
      .set({ deletedAt: new Date(), isActive: false })
      .where(eq(schema.users.id, peer));
    const page = await relationships.listBlocked(actor, undefined, 1);
    expect(page.items[0]!.user).toBeNull();
    expect(page.items[0]!.blockedUserId).toBe(peer);
    await expect(relationships.listBlocked(actor, "not-a-valid-cursor", 1)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      relationships.unblock(actor, peer, block.relationship.ownBlockId!),
    ).resolves.toMatchObject({ relationship: { state: "UNAVAILABLE" } });
  });

  it("paginates using database precision even when blocks share a millisecond", async () => {
    const f = await fixture(),
      other = await fixture();
    await relationships.block(f.actor, f.peer);
    await relationships.block(f.actor, other.peer);
    await db.execute(
      sql`UPDATE user_blocks SET created_at = CASE WHEN blocked_id = ${f.peer}::uuid THEN '2026-12-01T10:00:00.123456Z'::timestamptz ELSE '2026-12-01T10:00:00.123455Z'::timestamptz END WHERE blocker_id = ${f.actor}::uuid`,
    );
    const first = await relationships.listBlocked(f.actor, undefined, 1);
    const next = await relationships.listBlocked(f.actor, first.nextCursor!, 1);
    expect(first.items[0]!.blockedUserId).toBe(f.peer);
    expect(next.items[0]!.blockedUserId).toBe(other.peer);
    expect(next.hasMore).toBe(false);
  });

  it("backfills legacy direction/timestamp without restoring friendship and is replay-safe", async () => {
    const { actor, peer, low, high } = await fixture();
    const stamp = new Date("2026-12-01T12:00:00Z");
    await db
      .update(schema.friendships)
      .set({ status: "BLOCKED", respondedAt: stamp })
      .where(eq(schema.friendships.userLow, low));
    const result = await backfillUserBlocks(db);
    expect(result.inserted).toBeGreaterThanOrEqual(1);
    expect((await relationships.listBlocked(actor, undefined, 20)).items[0]!.blockedAt).toEqual(
      stamp,
    );
    expect(await friends.findByPair(actor, peer)).toBeNull();
    expect(await backfillUserBlocks(db)).toEqual({ inserted: 0, converted: 0 });
    expect((await relationships.snapshot(actor, peer)).state).toBe("BLOCKED_BY_ME");
    expect(low < high).toBe(true);
  });

  it("preserves an unconverted reverse legacy block when the peer also blocks", async () => {
    const { actor, peer, low } = await fixture();
    await db
      .update(schema.friendships)
      .set({ status: "BLOCKED" })
      .where(eq(schema.friendships.userLow, low));
    await relationships.block(peer, actor);
    const a = await relationships.snapshot(actor, peer),
      b = await relationships.snapshot(peer, actor);
    expect(a.state).toBe("BLOCKED_BY_ME");
    expect(b.state).toBe("BLOCKED_BY_ME");
    await relationships.unblock(peer, actor, b.ownBlockId!);
    expect((await relationships.snapshot(peer, actor)).state).toBe("UNAVAILABLE");
  });

  it("serializes concurrent opposite blocks without overwriting either direction", async () => {
    const { actor, peer } = await fixture();
    await Promise.all([relationships.block(actor, peer), relationships.block(peer, actor)]);
    expect((await relationships.snapshot(actor, peer)).state).toBe("BLOCKED_BY_ME");
    expect((await relationships.snapshot(peer, actor)).state).toBe("BLOCKED_BY_ME");
  });

  it.each([
    "send",
    "edit",
    "react",
    "friend-request",
    "call",
    "accept-friend",
    "accept-call",
    "token",
  ] as const)("rechecks %s after waiting behind Block's pair lock", async (action) => {
    const { actor, peer, direct, low, high } = await fixture();
    const old = await messages.createMessageWithConversationUpdate({
      conversationId: direct,
      senderId: actor,
      body: "before",
    });
    const [pendingFriend] =
      action === "accept-friend"
        ? await db
            .update(schema.friendships)
            .set({ status: "PENDING" })
            .where(eq(schema.friendships.userLow, low))
            .returning({ id: schema.friendships.id })
        : [];
    const [pendingCall] =
      action === "accept-call" || action === "token"
        ? await db
            .insert(schema.calls)
            .values({
              conversationId: direct,
              callerId: actor,
              calleeId: peer,
              media: "VOICE",
              status: "RINGING",
            })
            .returning({ id: schema.calls.id })
        : [];
    if (pendingCall) callIds.push(pendingCall.id);
    const client = await pool.connect();
    let open = false;
    let pending: Promise<unknown> | undefined;
    try {
      await client.query("BEGIN");
      open = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        CONTACT_PAIR_LOCK_NAMESPACE + `${low}:${high}`,
      ]);
      const task =
        action === "send"
          ? messages.createMessageWithConversationUpdate({
              conversationId: direct,
              senderId: actor,
              body: "after",
            })
          : action === "edit"
            ? messages.updateBody(old.message.id, actor, "after")
            : action === "react"
              ? messages.reactMessage(peer, old.message.id, "👍")
              : action === "friend-request"
                ? friends.createRequest(actor, peer)
                : action === "accept-friend"
                  ? friends.acceptRequest(pendingFriend!.id, peer)
                  : action === "accept-call"
                    ? calls.updateStatus(pendingCall!.id, ["RINGING"], {
                        status: "ACCEPTED",
                        answeredAt: new Date(),
                      })
                    : action === "token"
                      ? access.authorizeToken(actor, pendingCall!.id, async () => "signed")
                      : calls.createCall({
                          conversationId: direct,
                          callerId: actor,
                          calleeId: peer,
                          media: "VOICE",
                        });
      pending = task.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await vi.waitFor(
        async () => {
          const wait = await pool.query<{ waiting: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS waiting",
          );
          expect(wait.rows[0]!.waiting).toBe(true);
        },
        { timeout: 5000, interval: 20 },
      );
      await client.query(
        "INSERT INTO user_blocks (id, blocker_id, blocked_id) VALUES ($1, $2, $3)",
        [uuid(), actor, peer],
      );
      await client.query("DELETE FROM friendships WHERE user_low = $1 AND user_high = $2", [
        low,
        high,
      ]);
      await client.query("COMMIT");
      open = false;
      expect(await pending).toMatchObject({ error: { code: "CONTACT_UNAVAILABLE" } });
    } finally {
      if (open) await client.query("ROLLBACK");
      client.release();
      if (pending) await pending;
    }
  });
});
