import { lockContactPair, lockPendingFriendRequest, readRelationships } from "./policy.pg.js";
import { BusinessError } from "../../utils/errors/business.js";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { users } from "../user/schema.js";
import { SystemError } from "../../utils/errors/system.js";
import { conversationParticipants, conversations } from "../conversation/schema.js";
import type {
  AcceptedFriendRequest,
  CancelledFriendRequest,
  DeclinedFriendRequest,
  FriendRepository,
} from "./repository.js";
import { friendships } from "./schema.js";
import { canonicalPair, toCursorPage } from "../shared.js";

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const [rawDate, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    const createdAt = new Date(rawDate);
    return id && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : undefined;
  } catch {
    return undefined;
  }
}

const friendshipColumns = {
  id: friendships.id,
  requesterId: friendships.requesterId,
  addresseeId: friendships.addresseeId,
  status: friendships.status,
};

const acceptedConversationColumns = {
  id: conversations.id,
  deletedAt: conversations.deletedAt,
  lastMessagePreview: conversations.lastMessagePreview,
  lastMessageAt: conversations.lastMessageAt,
  createdAt: conversations.createdAt,
};

@Injectable()
export class FriendPgRepository implements FriendRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findByPair(userAId: string, userBId: string) {
    const [userLow, userHigh] = canonicalPair(userAId, userBId);
    const [row] = await this.db
      .select(friendshipColumns)
      .from(friendships)
      .where(and(eq(friendships.userLow, userLow), eq(friendships.userHigh, userHigh)))
      .limit(1);
    return row ?? null;
  }

  async createRequest(requesterId: string, addresseeId: string) {
    return this.db.transaction(async (tx) => {
      await lockContactPair(tx, requesterId, addresseeId);
      const state = (await readRelationships(tx, requesterId, [addresseeId])).get(addresseeId)!;
      if (state.state === "BLOCKED_BY_ME" || state.state === "UNAVAILABLE")
        throw new BusinessError("CONTACT_UNAVAILABLE");
      const [userLow, userHigh] = canonicalPair(requesterId, addresseeId);
      const [created] = await tx
        .insert(friendships)
        .values({ requesterId, addresseeId, userLow, userHigh, status: "PENDING" })
        .onConflictDoNothing({ target: [friendships.userLow, friendships.userHigh] })
        .returning(friendshipColumns);
      if (created) return { friendship: created, created: true };
      const [existing] = await tx
        .select(friendshipColumns)
        .from(friendships)
        .where(and(eq(friendships.userLow, userLow), eq(friendships.userHigh, userHigh)))
        .limit(1);
      if (!existing) throw new SystemError("database", "Friend request conflict row was not found");
      return { friendship: existing, created: false };
    });
  }

  async listFriendsPage(userId: string, cursor: string | undefined, limit: number) {
    const decoded = decodeCursor(cursor);
    const cursorFilter = decoded
      ? or(
          lt(friendships.createdAt, decoded.createdAt),
          and(eq(friendships.createdAt, decoded.createdAt), lt(friendships.id, decoded.id)),
        )
      : undefined;
    const [outgoing, incoming] = await Promise.all([
      this.db
        .select({
          id: users.id,
          createdAt: friendships.createdAt,
          friendshipId: friendships.id,
          name: users.fullName,
          username: users.username,
          avatarUrl: users.avatarUrl,
        })
        .from(friendships)
        .innerJoin(users, eq(friendships.addresseeId, users.id))
        .where(
          and(
            eq(friendships.requesterId, userId),
            eq(friendships.status, "ACCEPTED"),
            isNull(users.deletedAt),
            cursorFilter,
          ),
        )
        .orderBy(desc(friendships.createdAt), desc(friendships.id))
        .limit(limit + 1),
      this.db
        .select({
          id: users.id,
          createdAt: friendships.createdAt,
          friendshipId: friendships.id,
          name: users.fullName,
          username: users.username,
          avatarUrl: users.avatarUrl,
        })
        .from(friendships)
        .innerJoin(users, eq(friendships.requesterId, users.id))
        .where(
          and(
            eq(friendships.addresseeId, userId),
            eq(friendships.status, "ACCEPTED"),
            isNull(users.deletedAt),
            cursorFilter,
          ),
        )
        .orderBy(desc(friendships.createdAt), desc(friendships.id))
        .limit(limit + 1),
    ]);
    const merged = [...outgoing, ...incoming].sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (a.friendshipId < b.friendshipId ? 1 : -1),
    );
    const page = toCursorPage(merged.slice(0, limit + 1), limit, (friend) =>
      encodeCursor(friend.createdAt, friend.friendshipId),
    );
    return {
      ...page,
      items: page.items.map((friend) => ({
        id: friend.id,
        name: friend.name,
        username: friend.username,
        avatarUrl: friend.avatarUrl,
      })),
    };
  }

  async findAcceptedFriendIds(userId: string, candidates: string[]): Promise<Set<string>> {
    if (candidates.length === 0) return new Set();
    const rows = await this.db
      .select({ userLow: friendships.userLow, userHigh: friendships.userHigh })
      .from(friendships)
      .where(
        and(
          eq(friendships.status, "ACCEPTED"),
          or(
            and(eq(friendships.userLow, userId), inArray(friendships.userHigh, candidates)),
            and(eq(friendships.userHigh, userId), inArray(friendships.userLow, candidates)),
          ),
        ),
      );
    return new Set(rows.map((row) => (row.userLow === userId ? row.userHigh : row.userLow)));
  }

  async getAcceptedFriendIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .select({ userLow: friendships.userLow, userHigh: friendships.userHigh })
      .from(friendships)
      .where(
        and(
          eq(friendships.status, "ACCEPTED"),
          or(eq(friendships.userLow, userId), eq(friendships.userHigh, userId)),
        ),
      );
    return rows.map((row) => (row.userLow === userId ? row.userHigh : row.userLow));
  }

  async listRequestsPage(
    userId: string,
    incomingCursor: string | undefined,
    outgoingCursor: string | undefined,
    limit: number,
  ) {
    const [incomingRows, outgoingRows] = await Promise.all([
      this.db
        .select({
          id: friendships.id,
          createdAt: friendships.createdAt,
          user: {
            id: users.id,
            name: users.fullName,
            username: users.username,
            avatarUrl: users.avatarUrl,
          },
        })
        .from(friendships)
        .innerJoin(users, eq(friendships.requesterId, users.id))
        .where(
          and(
            eq(friendships.addresseeId, userId),
            eq(friendships.status, "PENDING"),
            isNull(users.deletedAt),
            decodeCursor(incomingCursor)
              ? or(
                  lt(friendships.createdAt, decodeCursor(incomingCursor)!.createdAt),
                  and(
                    eq(friendships.createdAt, decodeCursor(incomingCursor)!.createdAt),
                    lt(friendships.id, decodeCursor(incomingCursor)!.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(friendships.createdAt), desc(friendships.id))
        .limit(limit + 1),
      this.db
        .select({
          id: friendships.id,
          createdAt: friendships.createdAt,
          user: {
            id: users.id,
            name: users.fullName,
            username: users.username,
            avatarUrl: users.avatarUrl,
          },
        })
        .from(friendships)
        .innerJoin(users, eq(friendships.addresseeId, users.id))
        .where(
          and(
            eq(friendships.requesterId, userId),
            eq(friendships.status, "PENDING"),
            isNull(users.deletedAt),
            decodeCursor(outgoingCursor)
              ? or(
                  lt(friendships.createdAt, decodeCursor(outgoingCursor)!.createdAt),
                  and(
                    eq(friendships.createdAt, decodeCursor(outgoingCursor)!.createdAt),
                    lt(friendships.id, decodeCursor(outgoingCursor)!.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(friendships.createdAt), desc(friendships.id))
        .limit(limit + 1),
    ]);
    return {
      incoming: toCursorPage(
        incomingRows.map((row) => ({ ...row, direction: "incoming" as const })),
        limit,
        (row) => encodeCursor(row.createdAt, row.id),
      ),
      outgoing: toCursorPage(
        outgoingRows.map((row) => ({ ...row, direction: "outgoing" as const })),
        limit,
        (row) => encodeCursor(row.createdAt, row.id),
      ),
    };
  }

  async acceptRequest(
    requestId: string,
    addresseeId: string,
  ): Promise<AcceptedFriendRequest | null> {
    return this.db.transaction(async (tx) => {
      if (!(await lockPendingFriendRequest(tx, requestId, addresseeId))) return null;
      const [accepted] = await tx
        .update(friendships)
        .set({ status: "ACCEPTED", respondedAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(friendships.id, requestId),
            eq(friendships.addresseeId, addresseeId),
            eq(friendships.status, "PENDING"),
          ),
        )
        .returning({
          id: friendships.id,
          requesterId: friendships.requesterId,
          addresseeId: friendships.addresseeId,
        });
      if (!accepted) return null;

      const [userLow, userHigh] = canonicalPair(accepted.requesterId, accepted.addresseeId);
      const directKey = `${userLow}:${userHigh}`;
      let [conversation] = await tx
        .select(acceptedConversationColumns)
        .from(conversations)
        .where(eq(conversations.directKey, directKey))
        .limit(1);

      if (!conversation) {
        [conversation] = await tx
          .insert(conversations)
          .values({ kind: "DIRECT", directKey })
          .onConflictDoNothing()
          .returning(acceptedConversationColumns);
        // Another request may have created the same pair concurrently.
        if (!conversation) {
          [conversation] = await tx
            .select(acceptedConversationColumns)
            .from(conversations)
            .where(eq(conversations.directKey, directKey))
            .limit(1);
        }
      }
      if (!conversation)
        throw new SystemError("database", "Accepted friendship has no conversation");

      if (conversation.deletedAt) {
        [conversation] = await tx
          .update(conversations)
          .set({ deletedAt: null })
          .where(eq(conversations.id, conversation.id))
          .returning(acceptedConversationColumns);
      }

      await tx
        .insert(conversationParticipants)
        .values([
          { conversationId: conversation.id, userId: userLow, role: "MEMBER" },
          { conversationId: conversation.id, userId: userHigh, role: "MEMBER" },
        ])
        .onConflictDoUpdate({
          target: [conversationParticipants.conversationId, conversationParticipants.userId],
          set: { leftAt: null },
        });

      const [partner] = await tx
        .select({
          id: users.id,
          username: users.username,
          fullName: users.fullName,
          avatarUrl: users.avatarUrl,
        })
        .from(users)
        .where(eq(users.id, accepted.requesterId))
        .limit(1);
      if (!partner) throw new SystemError("database", "Accepted friend requester was not found");

      return {
        ...accepted,
        conversation: {
          id: conversation.id,
          kind: "DIRECT",
          partner: { ...partner, isOnline: false },
          lastMessagePreview: conversation.lastMessagePreview,
          lastMessageAt: conversation.lastMessageAt,
          unreadCount: 0,
          createdAt: conversation.createdAt,
        },
      };
    });
  }

  async deleteIncomingRequest(
    requestId: string,
    addresseeId: string,
  ): Promise<DeclinedFriendRequest | null> {
    const [row] = await this.db
      .delete(friendships)
      .where(
        and(
          eq(friendships.id, requestId),
          eq(friendships.addresseeId, addresseeId),
          eq(friendships.status, "PENDING"),
        ),
      )
      .returning({ id: friendships.id, requesterId: friendships.requesterId });
    return row ?? null;
  }

  async deleteOutgoingRequest(
    requestId: string,
    requesterId: string,
  ): Promise<CancelledFriendRequest | null> {
    const [row] = await this.db
      .delete(friendships)
      .where(
        and(
          eq(friendships.id, requestId),
          eq(friendships.requesterId, requesterId),
          eq(friendships.status, "PENDING"),
        ),
      )
      .returning({ id: friendships.id, addresseeId: friendships.addresseeId });
    return row ?? null;
  }

  async deleteAcceptedPair(userAId: string, userBId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await lockContactPair(tx, userAId, userBId);
      const [userLow, userHigh] = canonicalPair(userAId, userBId);
      const [row] = await tx
        .delete(friendships)
        .where(
          and(
            eq(friendships.userLow, userLow),
            eq(friendships.userHigh, userHigh),
            eq(friendships.status, "ACCEPTED"),
          ),
        )
        .returning({ id: friendships.id });
      return Boolean(row);
    });
  }
}
