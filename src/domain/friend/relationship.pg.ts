import { terminateBlockedDirectCalls } from "../call/contact-terminal.pg.js";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { canonicalPair, toCursorPage } from "../shared.js";
import { users } from "../user/schema.js";
import { conversations } from "../conversation/schema.js";
import { friendships, userBlocks } from "./schema.js";
import { lockContactPair, readRelationships } from "./policy.pg.js";
import type { RelationshipSnapshot } from "./policy.js";

const cursorSchema = z.tuple([z.string().datetime({ precision: 6 }), z.string().uuid()]);

function cursorValues(cursor?: string): [string, string] | undefined {
  if (cursor === undefined) return;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new BusinessError("BAD_REQUEST");
    return cursorSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new BusinessError("BAD_REQUEST");
  }
}

@Injectable()
export class RelationshipPgRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  snapshots(actorId: string, targetIds: readonly string[]) {
    return readRelationships(this.db, actorId, targetIds);
  }

  async enrich<T extends object>(
    actorId: string,
    rows: readonly T[],
    peerOf: (row: T) => string | undefined,
  ): Promise<Array<T & { relationship?: RelationshipSnapshot }>> {
    const snapshots = await this.snapshots(
      actorId,
      rows.flatMap((row) => {
        const peer = peerOf(row);
        return peer ? [peer] : [];
      }),
    );
    return rows.map((row) => {
      const peer = peerOf(row);
      return peer ? { ...row, relationship: snapshots.get(peer)! } : { ...row };
    });
  }

  async snapshot(actorId: string, peerId: string): Promise<RelationshipSnapshot> {
    return (await this.snapshots(actorId, [peerId])).get(peerId)!;
  }

  async block(actorId: string, peerId: string) {
    if (actorId === peerId) throw new BusinessError("BAD_REQUEST");
    return this.db.transaction(async (tx) => {
      await lockContactPair(tx, actorId, peerId);
      const [target] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, peerId), eq(users.isActive, true), isNull(users.deletedAt)))
        .for("share")
        .limit(1);
      if (!target) throw new BusinessError("CONTACT_UNAVAILABLE");
      // Preserve the original direction if maintenance left a legacy row behind.
      const [low, high] = canonicalPair(actorId, peerId);
      await tx.execute(sql`
        INSERT INTO user_blocks (id, blocker_id, blocked_id, created_at)
        SELECT id, requester_id, addressee_id, COALESCE(responded_at, updated_at, created_at)
        FROM friendships WHERE user_low = ${low}::uuid AND user_high = ${high}::uuid
          AND status = 'BLOCKED'
        ON CONFLICT (blocker_id, blocked_id) DO NOTHING
      `);
      const inserted = await tx
        .insert(userBlocks)
        .values({ blockerId: actorId, blockedId: peerId })
        .onConflictDoNothing({ target: [userBlocks.blockerId, userBlocks.blockedId] })
        .returning({ id: userBlocks.id });
      const removed = await tx
        .delete(friendships)
        .where(and(eq(friendships.userLow, low), eq(friendships.userHigh, high)))
        .returning({ status: friendships.status });
      const terminatedCalls = await terminateBlockedDirectCalls(tx, actorId, peerId);
      const [direct] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.kind, "DIRECT"), eq(conversations.directKey, `${low}:${high}`)))
        .limit(1);
      return {
        directConversationId: direct?.id,
        terminatedCalls,
        relationship: (await readRelationships(tx, actorId, [peerId])).get(peerId)!,
        changed: inserted.length > 0,
        removedFriendship: removed.some((r) => r.status === "ACCEPTED"),
      };
    });
  }

  async unblock(actorId: string, peerId: string, expectedBlockId: string) {
    if (actorId === peerId) throw new BusinessError("BAD_REQUEST");
    return this.db.transaction(async (tx) => {
      await lockContactPair(tx, actorId, peerId);
      const [existing] = await tx
        .select({ id: userBlocks.id })
        .from(userBlocks)
        .where(and(eq(userBlocks.blockerId, actorId), eq(userBlocks.blockedId, peerId)))
        .limit(1);
      if (existing && existing.id !== expectedBlockId.toLowerCase())
        throw new BusinessError("CONFLICT");
      const removed = await tx
        .delete(userBlocks)
        .where(
          and(
            eq(userBlocks.blockerId, actorId),
            eq(userBlocks.blockedId, peerId),
            eq(userBlocks.id, expectedBlockId),
          ),
        )
        .returning({ id: userBlocks.id });
      return {
        relationship: (await readRelationships(tx, actorId, [peerId])).get(peerId)!,
        changed: removed.length > 0,
      };
    });
  }

  async listBlocked(actorId: string, cursor: string | undefined, size: number) {
    const values = cursorValues(cursor);
    const rows = await this.db
      .select({
        blockId: userBlocks.id,
        blockedUserId: userBlocks.blockedId,
        blockedAt: userBlocks.createdAt,
        cursorTime: sql<string>`to_char(${userBlocks.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        profile: {
          id: users.id,
          fullName: users.fullName,
          username: users.username,
          avatarUrl: users.avatarUrl,
        },
        active: users.isActive,
        deletedAt: users.deletedAt,
      })
      .from(userBlocks)
      .leftJoin(users, eq(users.id, userBlocks.blockedId))
      .where(
        and(
          eq(userBlocks.blockerId, actorId),
          values
            ? or(
                lt(userBlocks.createdAt, sql`${values[0]}::timestamptz`),
                and(
                  eq(userBlocks.createdAt, sql`${values[0]}::timestamptz`),
                  lt(userBlocks.id, values[1]),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(userBlocks.createdAt), desc(userBlocks.id))
      .limit(size + 1);
    const page = toCursorPage(rows, size, (row) =>
      Buffer.from(JSON.stringify([row.cursorTime, row.blockId])).toString("base64url"),
    );
    return {
      ...page,
      items: page.items.map(
        ({ blockId, blockedUserId, blockedAt, profile, active, deletedAt }) => ({
          blockId,
          blockedUserId,
          blockedAt,
          user: active && !deletedAt ? profile : null,
        }),
      ),
    };
  }
}
