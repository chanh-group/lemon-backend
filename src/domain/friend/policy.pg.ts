import { CONTACT_PAIR_LOCK_NAMESPACE } from "./constants.js";
export { CONTACT_PAIR_LOCK_NAMESPACE } from "./constants.js";
import { alias } from "drizzle-orm/pg-core";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { canonicalPair } from "../shared.js";
import { users } from "../user/schema.js";
import { conversationParticipants, conversations } from "../conversation/schema.js";
import { friendships, userBlocks } from "./schema.js";
import { assertContact, relationshipSnapshot, type RelationshipSnapshot } from "./policy.js";

export type ContactTransaction = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

export async function lockContactPair(
  tx: ContactTransaction,
  actorId: string,
  peerId: string,
): Promise<void> {
  const pair = canonicalPair(actorId, peerId).join(":");
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${CONTACT_PAIR_LOCK_NAMESPACE + pair}, 0))`,
  );
}

export async function readRelationships(
  db: Pick<DrizzleDb, "select">,
  actorId: string,
  targetIds: readonly string[],
): Promise<Map<string, RelationshipSnapshot>> {
  const ids = [...new Set(targetIds)];
  if (ids.length === 0) return new Map();
  const own = alias(userBlocks, "own_block"),
    reverse = alias(userBlocks, "peer_block");
  const rows = await db
    .select({
      id: users.id,
      isActive: users.isActive,
      deletedAt: users.deletedAt,
      status: friendships.status,
      requesterId: friendships.requesterId,
      ownBlockId: own.id,
      peerBlockId: reverse.id,
    })
    .from(users)
    .leftJoin(
      friendships,
      and(
        eq(friendships.userLow, sql`least(${actorId}::uuid, ${users.id})`),
        eq(friendships.userHigh, sql`greatest(${actorId}::uuid, ${users.id})`),
      ),
    )
    .leftJoin(own, and(eq(own.blockerId, actorId), eq(own.blockedId, users.id)))
    .leftJoin(reverse, and(eq(reverse.blockerId, users.id), eq(reverse.blockedId, actorId)))
    .where(inArray(users.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    ids.map((id) => {
      const row = byId.get(id.toLowerCase());
      return [
        id,
        relationshipSnapshot(actorId, {
          userId: id,
          available: Boolean(row?.isActive && !row.deletedAt),
          ownBlockId: row?.ownBlockId ?? undefined,
          blockedByPeer: Boolean(row?.peerBlockId),
          friendship:
            row?.status && row.requesterId
              ? { status: row.status, requesterId: row.requesterId }
              : undefined,
        }),
      ];
    }),
  );
}

export async function assertContactInTransaction(
  tx: ContactTransaction,
  actorId: string,
  peerId: string,
): Promise<void> {
  const snapshot = (await readRelationships(tx, actorId, [peerId])).get(peerId)!;
  assertContact(snapshot);
}

/** Discover the pair before taking a conversation lock, then recheck in the same transaction. */
export async function lockDirectContact(
  tx: ContactTransaction,
  conversationId: string,
  actorId: string,
): Promise<string | undefined> {
  const [conversation] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (conversation?.kind !== "DIRECT") return;
  const [peer] = await tx
    .select({ id: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        ne(conversationParticipants.userId, actorId),
      ),
    )
    .limit(1);
  if (!peer) throw new BusinessError("CONTACT_UNAVAILABLE");
  await lockContactPair(tx, actorId, peer.id);
  await assertContactInTransaction(tx, actorId, peer.id);
  return peer.id;
}

export async function lockPendingFriendRequest(
  tx: ContactTransaction,
  requestId: string,
  actorId: string,
): Promise<boolean> {
  const [request] = await tx
    .select({ requesterId: friendships.requesterId, addresseeId: friendships.addresseeId })
    .from(friendships)
    .where(eq(friendships.id, requestId))
    .limit(1);
  if (!request || request.addresseeId !== actorId) return false;
  await lockContactPair(tx, request.requesterId, actorId);
  const snapshot = (await readRelationships(tx, actorId, [request.requesterId])).get(
    request.requesterId,
  )!;
  if (snapshot.state === "BLOCKED_BY_ME" || snapshot.state === "UNAVAILABLE")
    throw new BusinessError("CONTACT_UNAVAILABLE");
  return true;
}
