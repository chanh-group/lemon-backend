import { readRelationships } from "../friend/policy.pg.js";
import {
  getGroupMembership as getGroupMembershipInDb,
  isParticipant as isParticipantInDb,
  getParticipantUserIds as getParticipantUserIdsInDb,
  getActiveConversationIds as getActiveConversationIdsInDb,
} from "./membership.pg.js";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { v7 as uuidv7 } from "uuid";
import { and, asc, desc, eq, inArray, isNull, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { isUniqueViolation } from "../../utils/errors/pg.js";
import { messageHiddenForUsers, messageTombstones, messages } from "../message/schema.js";
import {
  ATTACHMENT_PREVIEW_TOKEN,
  MESSAGE_PREVIEW_LENGTH,
  MESSAGE_REVOKED_PREVIEW_TOKEN,
  STORY_REACTION_PREVIEW_TOKEN,
} from "../message/constants.js";
import { users } from "../user/schema.js";
import type {
  ConfirmedRead,
  ConversationRepository,
  ConversationWithPartner,
  CreatedGroupResult,
  GroupCreateRequestMatch,
} from "./repository.js";
import { avatarCleanupJobs, conversationParticipants, conversations } from "./schema.js";
import { messageNotHiddenForViewer, messageVisibleToParticipant } from "./visibility.js";
import { canonicalPair, toCursorPage } from "../shared.js";
import { GROUP_MAX_MEMBERS } from "./constants.js";
import {
  completeAvatarCleanupJobs as completeAvatarCleanupJobsInDb,
  failAvatarCleanupJobs as failAvatarCleanupJobsInDb,
  findPendingAvatarCleanupJobs as findPendingAvatarCleanupJobsInDb,
  getGroupAvatarUrls as getGroupAvatarUrlsFromDb,
} from "./avatar-cleanup.pg.js";
import { groupAvatarObjectKeyFromUrl } from "../../utils/storage/avatar.js";
import { revokeGroupCallMembership } from "../call/group/pg.js";
import type { GroupMembershipScope } from "../call/group/repository.js";

const partnerParticipants = alias(conversationParticipants, "partner_participants");
const lastSender = alias(users, "last_message_sender");

/**
 * Shared visibility predicates for a viewer's conversation inbox. The boundary
 * fields come from the viewer's participant row; all projections must use the
 * same rule or the inbox shows a preview the viewer cannot open.
 */
interface VisibilityScope {
  boundaryId: SQL;
  boundaryAt: SQL;
  wasEmpty: SQL;
  joinedAt: SQL;
  hiddenBoundary: SQL;
  hiddenLastMessage: SQL;
  eligibleMessageIds: SQL;
  eligibleTombstoneIds: SQL;
}

function visibilityScope(userId: string): VisibilityScope {
  const boundaryId = sql`(SELECT cp.history_boundary_message_id FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.user_id = ${userId}::uuid)`;
  const boundaryAt = sql`(SELECT cp.history_boundary_created_at FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.user_id = ${userId}::uuid)`;
  const wasEmpty = sql`(SELECT cp.history_boundary_was_empty FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.user_id = ${userId}::uuid)`;
  const joinedAt = sql`(SELECT cp.joined_at FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.user_id = ${userId}::uuid)`;
  return {
    boundaryId,
    boundaryAt,
    wasEmpty,
    joinedAt,
    hiddenBoundary: sql`(${boundaryId} IS NOT NULL
      AND (${boundaryAt} IS NULL
        OR NOT (ROW(${conversations.lastMessageAt}, ${conversations.lastMessageId}) > ROW(${boundaryAt}, ${boundaryId})))
      OR (${boundaryId} IS NULL
        AND ${wasEmpty} = false
        AND ${conversations.lastMessageAt} IS NOT NULL
        AND ${conversations.lastMessageAt} <= ${joinedAt}))`,
    hiddenLastMessage: sql`EXISTS (
      SELECT 1 FROM message_hidden_for_users h
      WHERE h.message_id = ${conversations.lastMessageId} AND h.user_id = ${userId}::uuid
    )`,
    eligibleMessageIds: sql`m.conversation_id = ${conversations.id}
      AND m.kind <> 'CALL'
      AND (
        (${boundaryId} IS NOT NULL AND ${boundaryAt} IS NOT NULL
          AND ROW(m.created_at, m.id) > ROW(${boundaryAt}, ${boundaryId}))
        OR (${boundaryId} IS NULL AND ${wasEmpty} = true)
        OR (${boundaryId} IS NULL AND ${wasEmpty} = false AND m.created_at > ${joinedAt})
      )
      AND NOT EXISTS (SELECT 1 FROM message_hidden_for_users h
        WHERE h.message_id = m.id AND h.user_id = ${userId}::uuid)`,
    eligibleTombstoneIds: sql`t.conversation_id = ${conversations.id}
      AND (
        (${boundaryId} IS NOT NULL AND ${boundaryAt} IS NOT NULL
          AND ROW(t.created_at, t.id) > ROW(${boundaryAt}, ${boundaryId}))
        OR (${boundaryId} IS NULL AND ${wasEmpty} = true)
        OR (${boundaryId} IS NULL AND ${wasEmpty} = false AND t.created_at > ${joinedAt})
      )
      AND NOT EXISTS (SELECT 1 FROM message_hidden_for_users h
        WHERE h.message_id = t.id AND h.user_id = ${userId}::uuid)`,
  };
}

/** The last message the viewer can actually see, used when the stored preview is hidden. */
function visibleFallback(scope: VisibilityScope) {
  return sql`(SELECT feed.preview, feed.sender_id, feed.created_at FROM (
    SELECT CASE
      WHEN m.deleted_at IS NOT NULL THEN ${MESSAGE_REVOKED_PREVIEW_TOKEN}
      WHEN m.kind = 'STORY_REACTION' THEN ${STORY_REACTION_PREVIEW_TOKEN}
      WHEN m.body IS NOT NULL AND m.body <> '' THEN left(m.body, ${MESSAGE_PREVIEW_LENGTH})
      ELSE ${ATTACHMENT_PREVIEW_TOKEN}
    END AS preview, m.sender_id, m.created_at, m.id
    FROM messages m WHERE ${scope.eligibleMessageIds}
    UNION ALL
    SELECT ${MESSAGE_REVOKED_PREVIEW_TOKEN} AS preview, t.sender_id, t.created_at, t.id
      FROM message_tombstones t WHERE ${scope.eligibleTombstoneIds}
  ) feed WHERE ${scope.hiddenLastMessage} AND (${scope.hiddenBoundary}) IS NOT TRUE
    ORDER BY feed.created_at DESC, feed.id DESC LIMIT 1)`;
}

function visiblePreview(scope: VisibilityScope) {
  return sql<string | null>`CASE WHEN ${scope.hiddenBoundary} THEN NULL ELSE CASE
    WHEN ${scope.hiddenLastMessage} THEN visible_fallback.preview
    ELSE ${conversations.lastMessagePreview} END END`;
}

function visibleSenderId(scope: VisibilityScope) {
  return sql<string | null>`CASE WHEN ${scope.hiddenBoundary} THEN NULL ELSE CASE
    WHEN ${scope.hiddenLastMessage} THEN visible_fallback.sender_id
    ELSE COALESCE(${messages.senderId},
      (SELECT t.sender_id FROM message_tombstones t WHERE t.id = ${conversations.lastMessageId})) END END`;
}

function visibleMessageAt(scope: VisibilityScope) {
  return sql<Date | null>`CASE WHEN ${scope.hiddenBoundary} THEN NULL ELSE CASE
    WHEN ${scope.hiddenLastMessage} THEN visible_fallback.created_at
    ELSE ${conversations.lastMessageAt} END END`.mapWith(conversations.lastMessageAt);
}

@Injectable()
export class ConversationPgRepository implements ConversationRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  /** One-time snapshot backfill; unresolved references keep hard revoke disabled. */
  async canEmitTyping(userId: string, conversationId: string): Promise<boolean> {
    const conversation = await this.findById(conversationId, userId);
    if (!conversation) return false;
    if (conversation.kind === "GROUP") return true;
    if (!conversation.partner) return false;
    return Boolean(
      (await readRelationships(this.db, userId, [conversation.partner.id])).get(
        conversation.partner.id,
      )?.permissions.emitTyping,
    );
  }

  async backfillRevocationBoundaries(): Promise<{
    boundaries: number;
    reads: number;
    unresolvedBoundaries: number;
    unresolvedReads: number;
  }> {
    return this.db.transaction(async (tx) => {
      const boundaries = await tx.execute(sql`
        UPDATE conversation_participants cp SET history_boundary_created_at = m.created_at
        FROM messages m WHERE cp.history_boundary_message_id = m.id
          AND cp.conversation_id = m.conversation_id AND cp.history_boundary_created_at IS NULL
        RETURNING cp.user_id
      `);
      const tombstoneBoundaries = await tx.execute(sql`
        UPDATE conversation_participants cp SET history_boundary_created_at = t.created_at
        FROM message_tombstones t WHERE cp.history_boundary_message_id = t.id
          AND cp.conversation_id = t.conversation_id AND cp.history_boundary_created_at IS NULL
        RETURNING cp.user_id
      `);
      const reads = await tx.execute(sql`
        UPDATE conversation_participants cp SET last_read_message_created_at = m.created_at
        FROM messages m WHERE cp.last_read_message_id = m.id
          AND cp.conversation_id = m.conversation_id AND cp.last_read_message_created_at IS NULL
        RETURNING cp.user_id
      `);
      const tombstoneReads = await tx.execute(sql`
        UPDATE conversation_participants cp SET last_read_message_created_at = t.created_at
        FROM message_tombstones t WHERE cp.last_read_message_id = t.id
          AND cp.conversation_id = t.conversation_id AND cp.last_read_message_created_at IS NULL
        RETURNING cp.user_id
      `);
      const unresolved = await tx.execute<{
        boundaries: number;
        reads: number;
      }>(sql`
        SELECT
          count(*) FILTER (WHERE history_boundary_message_id IS NOT NULL AND history_boundary_created_at IS NULL)::int AS boundaries,
          count(*) FILTER (WHERE last_read_message_id IS NOT NULL AND last_read_message_created_at IS NULL)::int AS reads
        FROM conversation_participants
      `);
      return {
        boundaries: boundaries.rows.length + tombstoneBoundaries.rows.length,
        reads: reads.rows.length + tombstoneReads.rows.length,
        unresolvedBoundaries: unresolved.rows[0]?.boundaries ?? 0,
        unresolvedReads: unresolved.rows[0]?.reads ?? 0,
      };
    });
  }

  private getDirectKey(userAId: string, userBId: string): string {
    const [low, high] = canonicalPair(userAId, userBId);
    return `${low}:${high}`;
  }

  async createGroup(input: {
    creatorId: string;
    title: string;
    memberIds: string[];
    clientRequestId: string;
    createRequestHash: string;
  }): Promise<CreatedGroupResult> {
    const [existing] = await this.db
      .select({
        id: conversations.id,
        deletedAt: conversations.deletedAt,
        createRequestHash: conversations.createRequestHash,
      })
      .from(conversations)
      .where(
        and(
          eq(conversations.creatorId, input.creatorId),
          eq(conversations.createRequestId, input.clientRequestId),
          eq(conversations.kind, "GROUP"),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.deletedAt || existing.createRequestHash !== input.createRequestHash) {
        throw new BusinessError("CONFLICT");
      }
      const conversation = await this.findById(existing.id, input.creatorId);
      if (!conversation) throw new BusinessError("NOT_PARTICIPANT");
      return { conversation, created: false };
    }

    try {
      return await this.db.transaction(async (tx) => {
        const [group] = await tx
          .insert(conversations)
          .values({
            kind: "GROUP",
            title: input.title,
            creatorId: input.creatorId,
            createRequestId: input.clientRequestId,
            createRequestHash: input.createRequestHash,
          })
          .returning({
            id: conversations.id,
            title: conversations.title,
            avatarUrl: conversations.avatarUrl,
            createdAt: conversations.createdAt,
          });
        await tx.insert(conversationParticipants).values([
          {
            conversationId: group.id,
            userId: input.creatorId,
            role: "ADMIN",
            historyBoundaryMessageId: null,
            historyBoundaryWasEmpty: true,
            joinGeneration: 1n,
          },
          ...input.memberIds.map((userId) => ({
            conversationId: group.id,
            userId,
            role: "MEMBER" as const,
            historyBoundaryMessageId: null,
            historyBoundaryWasEmpty: true,
            joinGeneration: 1n,
          })),
        ]);
        return {
          conversation: {
            id: group.id,
            kind: "GROUP" as const,
            directKey: null,
            title: group.title,
            avatarUrl: group.avatarUrl,
            memberCount: input.memberIds.length + 1,
            myRole: "ADMIN" as const,
            joinGeneration: "1",
            lastMessagePreview: null,
            lastMessageAt: null,
            createdAt: group.createdAt,
          },
          created: true,
        };
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err, "conversations_group_request_uq")) {
        const [retry] = await this.db
          .select({
            id: conversations.id,
            title: conversations.title,
            createRequestHash: conversations.createRequestHash,
            deletedAt: conversations.deletedAt,
          })
          .from(conversations)
          .where(
            and(
              eq(conversations.creatorId, input.creatorId),
              eq(conversations.createRequestId, input.clientRequestId),
            ),
          )
          .limit(1);
        if (retry && !retry.deletedAt && retry.createRequestHash === input.createRequestHash) {
          const conversation = await this.findById(retry.id, input.creatorId);
          if (!conversation) throw new BusinessError("NOT_PARTICIPANT");
          return { conversation, created: false };
        }
        throw new BusinessError("CONFLICT");
      }
      throw err;
    }
  }

  async findGroupCreateRequest(
    creatorId: string,
    clientRequestId: string,
  ): Promise<GroupCreateRequestMatch | null> {
    const [row] = await this.db
      .select({
        id: conversations.id,
        createRequestHash: conversations.createRequestHash,
        deletedAt: conversations.deletedAt,
      })
      .from(conversations)
      .where(
        and(
          eq(conversations.creatorId, creatorId),
          eq(conversations.createRequestId, clientRequestId),
          eq(conversations.kind, "GROUP"),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async addGroupMembers(
    conversationId: string,
    actorId: string,
    memberIds: string[],
  ): Promise<ConversationWithPartner> {
    return this.db.transaction(async (tx) => {
      const [group] = await tx
        .select({
          kind: conversations.kind,
          deletedAt: conversations.deletedAt,
          lastMessageId: conversations.lastMessageId,
          lastMessageAt: conversations.lastMessageAt,
          title: conversations.title,
          avatarUrl: conversations.avatarUrl,
          lastMessagePreview: conversations.lastMessagePreview,
          createdAt: conversations.createdAt,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for("update")
        .limit(1);
      if (!group || group.kind !== "GROUP" || group.deletedAt)
        throw new BusinessError("CONVERSATION_NOT_FOUND");
      const [actor] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, actorId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("update")
        .limit(1);
      if (actor?.role !== "ADMIN") throw new BusinessError("FORBIDDEN");
      const active = await tx
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            isNull(conversationParticipants.leftAt),
          ),
        );
      const activeSet = new Set(active.map(({ userId }) => userId));
      if (memberIds.some((id) => activeSet.has(id))) throw new BusinessError("CONFLICT");
      if (active.length + memberIds.length > GROUP_MAX_MEMBERS) {
        throw new BusinessError("GROUP_FULL");
      }
      const usersToAdd = await tx
        .select({ id: users.id, isActive: users.isActive })
        .from(users)
        .where(inArray(users.id, memberIds));
      if (usersToAdd.length !== memberIds.length || usersToAdd.some((user) => !user.isActive)) {
        throw new BusinessError("USER_NOT_FOUND");
      }
      // The inbox pointer survives a hard revoke, so a new member cannot see
      // tombstones or messages from before joining.
      let boundaryId = group.lastMessageId;
      let boundaryAt = group.lastMessageAt;
      if (!boundaryId || !boundaryAt) {
        // A legacy conversation can have a missing inbox pointer even though
        // tombstones remain. Treating that state as empty would expose old
        // revoked messages to the next member.
        const latest = await tx.execute<{ id: string; createdAt: string | Date }>(sql`
          SELECT feed.id, feed.created_at AS "createdAt" FROM (
            SELECT id, created_at FROM messages WHERE conversation_id = ${conversationId}::uuid
            UNION ALL
            SELECT id, created_at FROM message_tombstones WHERE conversation_id = ${conversationId}::uuid
          ) feed ORDER BY feed.created_at DESC, feed.id DESC LIMIT 1
        `);
        boundaryId = latest.rows[0]?.id ?? null;
        const latestAt = latest.rows[0]?.createdAt;
        boundaryAt = latestAt ? (latestAt instanceof Date ? latestAt : new Date(latestAt)) : null;
      }
      const boundaryWasEmpty = !boundaryId;
      const exactBoundaryAt = boundaryId
        ? sql`COALESCE(
        (SELECT created_at FROM messages WHERE id = ${boundaryId}::uuid AND conversation_id = ${conversationId}::uuid),
        (SELECT created_at FROM message_tombstones WHERE id = ${boundaryId}::uuid AND conversation_id = ${conversationId}::uuid),
        ${boundaryAt}::timestamptz
      )`
        : null;

      await tx
        .insert(conversationParticipants)
        .values(
          memberIds.map((userId) => ({
            conversationId,
            userId,
            role: "MEMBER" as const,
            historyBoundaryMessageId: boundaryId,
            historyBoundaryCreatedAt: exactBoundaryAt,
            historyBoundaryWasEmpty: boundaryWasEmpty,
            joinGeneration: 1n,
          })),
        )
        .onConflictDoUpdate({
          target: [conversationParticipants.conversationId, conversationParticipants.userId],
          set: {
            role: "MEMBER",
            joinedAt: sql`clock_timestamp()`,
            leftAt: null,
            lastReadMessageId: boundaryId,
            lastReadMessageCreatedAt: exactBoundaryAt,
            lastReadAt: sql`clock_timestamp()`,
            historyBoundaryMessageId: boundaryId,
            historyBoundaryCreatedAt: exactBoundaryAt,
            historyBoundaryWasEmpty: boundaryWasEmpty,
            joinGeneration: sql`${conversationParticipants.joinGeneration} + 1`,
          },
          where: sql`${conversationParticipants.leftAt} IS NOT NULL`,
        });
      await tx
        .update(conversations)
        .set({ unreadRevision: sql`${conversations.unreadRevision} + 1` })
        .where(eq(conversations.id, conversationId));
      return {
        id: conversationId,
        kind: "GROUP" as const,
        directKey: null,
        title: group.title,
        avatarUrl: group.avatarUrl,
        lastMessagePreview: group.lastMessagePreview,
        lastMessageAt: group.lastMessageAt,
        createdAt: group.createdAt,
        myRole: "ADMIN" as const,
        memberCount: active.length + memberIds.length,
      };
    });
  }

  async removeGroupMember(
    conversationId: string,
    actorId: string,
    userId: string,
    callScope?: GroupMembershipScope,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [group] = await tx
        .select({ kind: conversations.kind })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for("update")
        .limit(1);
      if (!group || group.kind !== "GROUP") throw new BusinessError("CONVERSATION_NOT_FOUND");
      const [actor] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, actorId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("update")
        .limit(1);
      const [target] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("update")
        .limit(1);
      if (actor?.role !== "ADMIN" || !target || actorId === userId)
        throw new BusinessError("FORBIDDEN");
      await tx
        .update(conversationParticipants)
        .set({ leftAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        );
      await tx
        .update(conversations)
        .set({ unreadRevision: sql`${conversations.unreadRevision} + 1` })
        .where(eq(conversations.id, conversationId));
      await revokeGroupCallMembership(tx, conversationId, [userId], false, callScope);
    });
  }

  async updateGroup(conversationId: string, actorId: string, title: string): Promise<void> {
    await this.updateGroupMetadata(conversationId, actorId, { title });
  }

  async updateGroupAvatar(
    conversationId: string,
    actorId: string,
    avatarUrl: string,
  ): Promise<void> {
    await this.updateGroupMetadata(conversationId, actorId, { avatarUrl });
  }

  async getGroupAvatarUrl(conversationId: string): Promise<string | null> {
    const [group] = await this.db
      .select({ avatarUrl: conversations.avatarUrl })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.kind, "GROUP"),
          isNull(conversations.deletedAt),
        ),
      )
      .limit(1);
    return group?.avatarUrl ?? null;
  }

  async getAccessibleGroupAvatarUrl(
    conversationId: string,
    userId: string,
  ): Promise<{ avatarUrl: string | null } | null> {
    const [group] = await this.db
      .select({ avatarUrl: conversations.avatarUrl })
      .from(conversations)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, conversations.id),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.kind, "GROUP"),
          isNull(conversations.deletedAt),
        ),
      )
      .limit(1);
    return group ?? null;
  }

  private async updateGroupMetadata(
    conversationId: string,
    actorId: string,
    changes: { title?: string; avatarUrl?: string },
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [group] = await tx
        .select({
          id: conversations.id,
          avatarUrl: conversations.avatarUrl,
          kind: conversations.kind,
          deletedAt: conversations.deletedAt,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for("update")
        .limit(1);
      if (!group || group.kind !== "GROUP" || group.deletedAt) {
        throw new BusinessError("CONVERSATION_NOT_FOUND");
      }
      const [actor] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, actorId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .limit(1);
      if (!actor) throw new BusinessError("NOT_PARTICIPANT");
      if (actor.role !== "ADMIN") throw new BusinessError("FORBIDDEN");

      if (
        changes.avatarUrl !== undefined &&
        group.avatarUrl &&
        group.avatarUrl !== changes.avatarUrl
      ) {
        const oldObjectKey = groupAvatarObjectKeyFromUrl(group.avatarUrl, conversationId);
        if (oldObjectKey) {
          await tx
            .insert(avatarCleanupJobs)
            .values({
              id: uuidv7(),
              conversationId,
              objectKey: oldObjectKey,
              status: "PENDING",
            })
            .onConflictDoNothing();
        }
      }

      await tx
        .update(conversations)
        .set({ ...changes, updatedAt: sql`now()` })
        .where(
          and(
            eq(conversations.id, conversationId),
            eq(conversations.kind, "GROUP"),
            isNull(conversations.deletedAt),
          ),
        );
    });
  }

  async updateMemberRole(
    conversationId: string,
    actorId: string,
    userId: string,
    role: "ADMIN" | "MEMBER",
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.id, conversationId),
            eq(conversations.kind, "GROUP"),
            isNull(conversations.deletedAt),
          ),
        )
        .for("update");
      if (!locked) throw new BusinessError("CONVERSATION_NOT_FOUND");
      const [actor] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, actorId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .limit(1);
      const [target] = await tx
        .select({ role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .limit(1);
      if (actor?.role !== "ADMIN" || !target || actorId === userId)
        throw new BusinessError("FORBIDDEN");
      await tx
        .update(conversationParticipants)
        .set({ role })
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        );
    });
  }
  async leaveGroup(
    conversationId: string,
    userId: string,
    callScope?: GroupMembershipScope,
  ): Promise<{ closed: boolean }> {
    return this.db.transaction(async (tx) => {
      const [group] = await tx
        .select({ kind: conversations.kind, avatarUrl: conversations.avatarUrl })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for("update")
        .limit(1);
      if (!group || group.kind !== "GROUP") throw new BusinessError("CONVERSATION_NOT_FOUND");
      const active = await tx
        .select({ userId: conversationParticipants.userId, role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            isNull(conversationParticipants.leftAt),
          ),
        );
      const leaving = active.find((member) => member.userId === userId);
      if (!leaving) throw new BusinessError("NOT_PARTICIPANT");
      if (
        leaving.role === "ADMIN" &&
        active.length > 1 &&
        !active.some((member) => member.userId !== userId && member.role === "ADMIN")
      )
        throw new BusinessError("LAST_ADMIN_REQUIRED");
      await tx
        .update(conversationParticipants)
        .set({ leftAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
          ),
        );
      const closed = active.length === 1;
      if (closed && group.avatarUrl) {
        const oldObjectKey = groupAvatarObjectKeyFromUrl(group.avatarUrl, conversationId);
        if (oldObjectKey) {
          await tx
            .insert(avatarCleanupJobs)
            .values({
              id: uuidv7(),
              conversationId,
              objectKey: oldObjectKey,
              status: "PENDING",
            })
            .onConflictDoNothing();
        }
      }
      await tx
        .update(conversations)
        .set({
          unreadRevision: sql`${conversations.unreadRevision} + 1`,
          ...(closed ? { deletedAt: sql`now()` } : {}),
        })
        .where(eq(conversations.id, conversationId));
      await revokeGroupCallMembership(tx, conversationId, [userId], closed, callScope);
      return { closed };
    });
  }

  async disbandGroup(
    conversationId: string,
    actorId: string,
    callScope?: GroupMembershipScope,
  ): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const [group] = await tx
        .select({
          kind: conversations.kind,
          deletedAt: conversations.deletedAt,
          avatarUrl: conversations.avatarUrl,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .for("update")
        .limit(1);
      if (!group || group.kind !== "GROUP" || group.deletedAt)
        throw new BusinessError("CONVERSATION_NOT_FOUND");
      const active = await tx
        .select({ userId: conversationParticipants.userId, role: conversationParticipants.role })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            isNull(conversationParticipants.leftAt),
          ),
        );
      const actor = active.find((member) => member.userId === actorId);
      if (actor?.role !== "ADMIN") throw new BusinessError("FORBIDDEN");

      if (group.avatarUrl) {
        const oldObjectKey = groupAvatarObjectKeyFromUrl(group.avatarUrl, conversationId);
        if (oldObjectKey) {
          await tx
            .insert(avatarCleanupJobs)
            .values({
              id: uuidv7(),
              conversationId,
              objectKey: oldObjectKey,
              status: "PENDING",
            })
            .onConflictDoNothing();
        }
      }

      await tx
        .update(conversationParticipants)
        .set({ leftAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            isNull(conversationParticipants.leftAt),
          ),
        );
      await tx
        .update(conversations)
        .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(conversations.id, conversationId));
      const memberIds = active.map((member) => member.userId);
      await revokeGroupCallMembership(tx, conversationId, memberIds, true, callScope);
      return memberIds;
    });
  }

  async listMembers(conversationId: string) {
    return this.db
      .select({
        id: users.id,
        username: users.username,
        fullName: users.fullName,
        avatarUrl: users.avatarUrl,
        role: conversationParticipants.role,
        joinedAt: conversationParticipants.joinedAt,
      })
      .from(conversationParticipants)
      .innerJoin(users, eq(users.id, conversationParticipants.userId))
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .orderBy(asc(conversationParticipants.joinedAt), asc(users.id));
  }

  async getGroupMembership(conversationId: string, userId: string) {
    return getGroupMembershipInDb(this.db, conversationId, userId);
  }

  async canAccessMessage(
    conversationId: string,
    userId: string,
    messageId: string,
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, messages.conversationId),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.conversationId, conversationId),
          messageNotHiddenForViewer(sql`${messages.id}`, userId),
          messageVisibleToParticipant(
            eq(messages.conversationId, conversationParticipants.conversationId),
          ),
        ),
      )
      .limit(1);
    if (row) return true;
    const [tombstone] = await this.db
      .select({ id: messageTombstones.id })
      .from(messageTombstones)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, messageTombstones.conversationId),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .where(
        and(
          eq(messageTombstones.id, messageId),
          eq(messageTombstones.conversationId, conversationId),
          notExists(
            this.db
              .select({ messageId: messageHiddenForUsers.messageId })
              .from(messageHiddenForUsers)
              .where(
                and(
                  eq(messageHiddenForUsers.messageId, messageTombstones.id),
                  eq(messageHiddenForUsers.userId, userId),
                ),
              ),
          ),
          messageVisibleToParticipant(
            eq(messageTombstones.conversationId, conversationParticipants.conversationId),
            { createdAt: sql`${messageTombstones.createdAt}`, id: sql`${messageTombstones.id}` },
          ),
        ),
      )
      .limit(1);
    return Boolean(tombstone);
  }

  async getMessageRecipientUserIds(conversationId: string, messageId: string): Promise<string[]> {
    const boundaryVisible = messageVisibleToParticipant(
      eq(messages.conversationId, conversationId),
    );
    const rows = await this.db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .innerJoin(
        messages,
        and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)),
      )
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          isNull(conversationParticipants.leftAt),
          boundaryVisible,
          messageNotHiddenForViewer(sql`${messages.id}`, sql`${conversationParticipants.userId}`),
        ),
      );
    if (rows.length > 0) return rows.map(({ userId }) => userId);
    const tombstoneRows = await this.db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .innerJoin(
        messageTombstones,
        and(
          eq(messageTombstones.id, messageId),
          eq(messageTombstones.conversationId, conversationId),
        ),
      )
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          isNull(conversationParticipants.leftAt),
          messageVisibleToParticipant(
            sql`${messageTombstones.conversationId} = ${conversationId}`,
            {
              createdAt: sql`${messageTombstones.createdAt}`,
              id: sql`${messageTombstones.id}`,
            },
          ),
          notExists(
            this.db
              .select({ messageId: messageHiddenForUsers.messageId })
              .from(messageHiddenForUsers)
              .where(
                and(
                  eq(messageHiddenForUsers.messageId, messageTombstones.id),
                  eq(messageHiddenForUsers.userId, conversationParticipants.userId),
                ),
              ),
          ),
        ),
      );
    return tombstoneRows.map(({ userId }) => userId);
  }

  async findDirectByParticipants(
    userAId: string,
    userBId: string,
  ): Promise<ConversationWithPartner | null> {
    const directKey = this.getDirectKey(userAId, userBId);
    const scope = visibilityScope(userAId);
    const fallback = sql`${visibleFallback(scope)} AS visible_fallback`;

    const [row] = await this.db
      .select({
        id: conversations.id,
        kind: conversations.kind,
        directKey: conversations.directKey,
        title: conversations.title,
        avatarUrl: conversations.avatarUrl,
        myRole: conversationParticipants.role,
        memberCount: sql<number>`(SELECT count(*)::int FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.left_at IS NULL)`,
        lastMessagePreview: visiblePreview(scope),
        lastMessageSenderId: visibleSenderId(scope),
        lastMessageSender: {
          id: lastSender.id,
          username: lastSender.username,
          fullName: lastSender.fullName,
          avatarUrl: lastSender.avatarUrl,
        },
        lastMessageAt: visibleMessageAt(scope),
        createdAt: conversations.createdAt,
        partner: {
          id: users.id,
          username: users.username,
          fullName: users.fullName,
          avatarUrl: users.avatarUrl,
        },
      })
      .from(conversations)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, conversations.id),
          eq(conversationParticipants.userId, userAId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .innerJoin(users, eq(users.id, userBId))
      .leftJoinLateral(fallback, sql`true`)
      .leftJoin(messages, eq(conversations.lastMessageId, messages.id))
      .leftJoin(lastSender, eq(lastSender.id, visibleSenderId(scope)))
      .where(and(eq(conversations.directKey, directKey), isNull(conversations.deletedAt)))
      .limit(1);

    return row ?? null;
  }

  async createDirectConversation(
    userAId: string,
    userBId: string,
  ): Promise<ConversationWithPartner> {
    const directKey = this.getDirectKey(userAId, userBId);

    try {
      return await this.db.transaction(async (tx) => {
        const [existingConv] = await tx
          .select({
            id: conversations.id,
            createdAt: conversations.createdAt,
            lastMessageId: conversations.lastMessageId,
            lastMessagePreview: conversations.lastMessagePreview,
            lastMessageAt: conversations.lastMessageAt,
          })
          .from(conversations)
          .where(and(eq(conversations.directKey, directKey), isNull(conversations.deletedAt)))
          .limit(1);

        let convId: string;
        let createdAt: Date;
        let lastMessagePreview: string | null = null;
        let lastMessageSenderId: string | null = null;
        let lastMessageAt: Date | null = null;

        if (existingConv) {
          convId = existingConv.id;
          createdAt = existingConv.createdAt;
          lastMessagePreview = existingConv.lastMessagePreview;
          lastMessageAt = existingConv.lastMessageAt;
          if (existingConv.lastMessageId) {
            const [lastMsg] = await tx
              .select({ senderId: messages.senderId })
              .from(messages)
              .where(eq(messages.id, existingConv.lastMessageId))
              .limit(1);
            lastMessageSenderId = lastMsg?.senderId ?? null;
          }
        } else {
          const [newConv] = await tx
            .insert(conversations)
            .values({
              kind: "DIRECT",
              directKey,
            })
            .returning({ id: conversations.id, createdAt: conversations.createdAt });
          convId = newConv.id;
          createdAt = newConv.createdAt;
        }

        // Ensure both participants exist
        const [participantLow, participantHigh] = canonicalPair(userAId, userBId);
        await tx
          .insert(conversationParticipants)
          .values([
            {
              conversationId: convId,
              userId: participantLow,
              role: "MEMBER",
              historyBoundaryMessageId: null,
              historyBoundaryWasEmpty: true,
              joinGeneration: 1n,
            },
            {
              conversationId: convId,
              userId: participantHigh,
              role: "MEMBER",
              historyBoundaryMessageId: null,
              historyBoundaryWasEmpty: true,
              joinGeneration: 1n,
            },
          ])
          .onConflictDoNothing();

        const [partner] = await tx
          .select({
            id: users.id,
            username: users.username,
            fullName: users.fullName,
            avatarUrl: users.avatarUrl,
          })
          .from(users)
          .where(eq(users.id, userBId))
          .limit(1);

        return {
          id: convId,
          kind: "DIRECT",
          directKey,
          lastMessagePreview,
          lastMessageSenderId,
          lastMessageAt,
          createdAt,
          partner,
        };
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err, "conversations_direct_key_uq")) {
        const existing = await this.findDirectByParticipants(userAId, userBId);
        if (existing) return existing;
        throw new BusinessError("CONFLICT");
      }
      throw err;
    }
  }

  async findUserConversations(userId: string, limit: number, cursor?: string) {
    // Apply pagination before loading participant details so users with many
    // conversations do not create an unbounded IN list.
    // This exact expression is backed by conversations_inbox_order_idx. The
    // viewer-specific visibility CASE is still computed in the projection, but
    // using it for pagination forced a full sort of every conversation.
    const activityOrder = sql`COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt})`;
    const conditions = [
      eq(conversationParticipants.userId, userId),
      isNull(conversationParticipants.leftAt),
      isNull(conversations.deletedAt),
    ];
    if (cursor) {
      const [cursorRow] = await this.db
        .select({ activity: activityOrder })
        .from(conversations)
        .innerJoin(
          conversationParticipants,
          eq(conversationParticipants.conversationId, conversations.id),
        )
        .where(
          and(
            eq(conversations.id, cursor),
            isNull(conversations.deletedAt),
            // The cursor must belong to the caller, matching the inbox membership
            // rule, or a foreign conversation id could shift the page boundary.
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .limit(1);
      if (!cursorRow) return { items: [], hasMore: false };
      const cursorActivity = cursorRow.activity;
      conditions.push(
        sql`(${activityOrder} < ${cursorActivity}
          OR (${activityOrder} = ${cursorActivity} AND ${conversations.id} < ${cursor}))`,
      );
    }
    const convRows = await this.db
      .select({
        id: conversations.id,
        kind: conversations.kind,
        directKey: conversations.directKey,
        title: conversations.title,
        avatarUrl: conversations.avatarUrl,
        myRole: conversationParticipants.role,
        lastMessagePreview: sql<string | null>`NULL`,
        lastMessageAt: sql<Date | null>`NULL`,
        createdAt: conversations.createdAt,
        lastReadMessageId: conversationParticipants.lastReadMessageId,
        unreadRevision: sql<string>`${conversations.unreadRevision}::text`,
        joinGeneration: sql<string>`${conversationParticipants.joinGeneration}::text`,
      })
      .from(conversationParticipants)
      .innerJoin(conversations, eq(conversationParticipants.conversationId, conversations.id))
      .where(and(...conditions))
      .orderBy(desc(activityOrder), desc(conversations.id))
      .limit(limit + 1);
    const page = toCursorPage(convRows, limit, (conversation) => conversation.id);
    if (page.items.length === 0) return page;

    const pageIds = page.items.map((conv) => conv.id);
    const directIds = page.items.filter((conv) => conv.kind === "DIRECT").map((conv) => conv.id);

    // Enrich only the selected page. In particular, fallback visibility queries
    // must not run for every conversation in the inbox before LIMIT is applied.
    const scope = visibilityScope(userId);
    const fallback = sql`${visibleFallback(scope)} AS visible_fallback`;
    const memberCounts = sql`(
      SELECT cp.conversation_id, count(*)::int AS member_count
      FROM conversation_participants cp
      WHERE cp.conversation_id IN (${sql.join(
        pageIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        AND cp.left_at IS NULL
        AND EXISTS (
          SELECT 1 FROM conversation_participants viewer
          WHERE viewer.conversation_id = cp.conversation_id
            AND viewer.user_id = ${userId}::uuid
            AND viewer.left_at IS NULL
        )
      GROUP BY cp.conversation_id
    ) AS active_member_counts`;
    const [details, otherParticipants] = await Promise.all([
      this.db
        .select({
          id: conversations.id,
          lastMessagePreview: visiblePreview(scope),
          lastMessageSenderId: visibleSenderId(scope),
          lastMessageSender: {
            id: lastSender.id,
            username: lastSender.username,
            fullName: lastSender.fullName,
            avatarUrl: lastSender.avatarUrl,
          },
          lastMessageAt: visibleMessageAt(scope),
          memberCount: sql<number>`active_member_counts.member_count`,
        })
        .from(conversations)
        .innerJoin(
          conversationParticipants,
          and(
            eq(conversationParticipants.conversationId, conversations.id),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .leftJoinLateral(fallback, sql`true`)
        .leftJoin(memberCounts, sql`active_member_counts.conversation_id = ${conversations.id}`)
        .leftJoin(messages, eq(conversations.lastMessageId, messages.id))
        .leftJoin(lastSender, eq(lastSender.id, visibleSenderId(scope)))
        .where(and(inArray(conversations.id, pageIds), isNull(conversations.deletedAt))),
      directIds.length === 0
        ? Promise.resolve([])
        : this.db
            .select({
              conversationId: conversationParticipants.conversationId,
              user: {
                id: users.id,
                username: users.username,
                fullName: users.fullName,
                avatarUrl: users.avatarUrl,
              },
            })
            .from(conversationParticipants)
            .innerJoin(
              partnerParticipants,
              and(
                eq(partnerParticipants.conversationId, conversationParticipants.conversationId),
                ne(partnerParticipants.userId, userId),
                isNull(partnerParticipants.leftAt),
              ),
            )
            .innerJoin(users, eq(partnerParticipants.userId, users.id))
            .where(
              and(
                inArray(conversationParticipants.conversationId, directIds),
                eq(conversationParticipants.userId, userId),
                isNull(conversationParticipants.leftAt),
              ),
            ),
    ]);

    const detailMap = new Map(details.map((detail) => [detail.id, detail]));
    const partnerMap = new Map(otherParticipants.map((p) => [p.conversationId, p.user]));
    const items = page.items.flatMap((conv) => {
      const detailsForConversation = detailMap.get(conv.id);
      if (!detailsForConversation) return [];
      return [
        {
          ...conv,
          ...detailsForConversation,
          ...(conv.kind === "DIRECT" ? { partner: partnerMap.get(conv.id) } : {}),
        },
      ];
    });

    // Cursor tracks the scan position (toCursorPage), not the delivered rows:
    // enrichment may drop rows, but the next page must resume after the whole
    // scanned page or dropped tail rows would stall pagination.
    return {
      ...page,
      items,
    };
  }

  async findById(conversationId: string, userId: string): Promise<ConversationWithPartner | null> {
    const scope = visibilityScope(userId);
    const fallback = sql`${visibleFallback(scope)} AS visible_fallback`;
    const [row] = await this.db
      .select({
        id: conversations.id,
        kind: conversations.kind,
        directKey: conversations.directKey,
        lastMessagePreview: visiblePreview(scope),
        lastMessageSenderId: visibleSenderId(scope),
        lastMessageAt: visibleMessageAt(scope),
        createdAt: conversations.createdAt,
        lastReadMessageId: conversationParticipants.lastReadMessageId,
        unreadRevision: sql<string>`${conversations.unreadRevision}::text`,
        partnerId: users.id,
        partnerUsername: users.username,
        partnerFullName: users.fullName,
        partnerAvatarUrl: users.avatarUrl,
        lastMessageSenderUserId: lastSender.id,
        lastMessageSenderUsername: lastSender.username,
        lastMessageSenderFullName: lastSender.fullName,
        lastMessageSenderAvatarUrl: lastSender.avatarUrl,
        title: conversations.title,
        avatarUrl: conversations.avatarUrl,
        myRole: conversationParticipants.role,
        memberCount: sql<number>`(SELECT count(*)::int FROM conversation_participants cp WHERE cp.conversation_id = ${conversations.id} AND cp.left_at IS NULL)`,
        historyBoundaryMessageId: conversationParticipants.historyBoundaryMessageId,
        historyBoundaryWasEmpty: conversationParticipants.historyBoundaryWasEmpty,
        joinGeneration: sql<string>`${conversationParticipants.joinGeneration}::text`,
        lastReadAt: conversationParticipants.lastReadAt,
      })
      .from(conversations)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, conversations.id),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .leftJoin(
        partnerParticipants,
        and(
          eq(conversations.kind, "DIRECT"),
          eq(partnerParticipants.conversationId, conversations.id),
          ne(partnerParticipants.userId, userId),
          isNull(partnerParticipants.leftAt),
        ),
      )
      .leftJoin(users, eq(partnerParticipants.userId, users.id))
      .leftJoinLateral(fallback, sql`true`)
      .leftJoin(messages, eq(conversations.lastMessageId, messages.id))
      .leftJoin(lastSender, eq(lastSender.id, visibleSenderId(scope)))
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .limit(1);

    if (!row) return null;

    return {
      id: row.id,
      kind: row.kind,
      directKey: row.directKey,
      lastMessagePreview: row.lastMessagePreview,
      lastMessageSenderId: row.lastMessageSenderId,
      lastMessageSender:
        row.lastMessageSenderUserId &&
        row.lastMessageSenderUsername &&
        row.lastMessageSenderFullName
          ? {
              id: row.lastMessageSenderUserId,
              username: row.lastMessageSenderUsername,
              fullName: row.lastMessageSenderFullName,
              avatarUrl: row.lastMessageSenderAvatarUrl,
            }
          : undefined,
      lastMessageAt: row.lastMessageAt,
      title: row.title,
      avatarUrl: row.avatarUrl,
      myRole: row.myRole,
      memberCount: row.memberCount,
      historyBoundaryMessageId: row.historyBoundaryMessageId,
      historyBoundaryWasEmpty: row.historyBoundaryWasEmpty,
      joinGeneration: row.joinGeneration,
      lastReadAt: row.lastReadAt,
      createdAt: row.createdAt,
      partner:
        row.partnerId && row.partnerUsername && row.partnerFullName
          ? {
              id: row.partnerId,
              username: row.partnerUsername,
              fullName: row.partnerFullName,
              avatarUrl: row.partnerAvatarUrl,
            }
          : undefined,
      lastReadMessageId: row.lastReadMessageId,
      unreadRevision: row.unreadRevision,
    };
  }

  async existsById(conversationId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .limit(1);
    return Boolean(row);
  }

  async isParticipant(conversationId: string, userId: string): Promise<boolean> {
    return isParticipantInDb(this.db, conversationId, userId);
  }

  async getParticipantUserIds(conversationId: string): Promise<string[]> {
    return getParticipantUserIdsInDb(this.db, conversationId);
  }

  async getActiveConversationIds(userId: string): Promise<string[]> {
    return getActiveConversationIdsInDb(this.db, userId);
  }

  async updateLastRead(
    conversationId: string,
    userId: string,
    messageId: string,
  ): Promise<ConfirmedRead> {
    return this.db.transaction(async (tx) => {
      const [participant] = await tx
        .select({
          lastReadMessageId: conversationParticipants.lastReadMessageId,
          readAt: conversationParticipants.lastReadAt,
          lastReadMessageCreatedAt: sql<
            string | null
          >`${conversationParticipants.lastReadMessageCreatedAt}::text`,
          historyBoundaryMessageId: conversationParticipants.historyBoundaryMessageId,
          historyBoundaryCreatedAt: sql<
            string | null
          >`${conversationParticipants.historyBoundaryCreatedAt}::text`,
          historyBoundaryWasEmpty: conversationParticipants.historyBoundaryWasEmpty,
          joinedAt: sql<string>`${conversationParticipants.joinedAt}::text`,
        })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!participant) throw new BusinessError("NOT_PARTICIPANT");

      const [liveMessage] = await tx
        .select({ id: messages.id, createdAt: sql<string>`${messages.createdAt}::text` })
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.conversationId, conversationId),
            notExists(
              tx
                .select({ messageId: messageHiddenForUsers.messageId })
                .from(messageHiddenForUsers)
                .where(
                  and(
                    eq(messageHiddenForUsers.messageId, messages.id),
                    eq(messageHiddenForUsers.userId, userId),
                  ),
                ),
            ),
          ),
        )
        .limit(1);
      // A revoked message remains visible as a tombstone and can be the
      // newest item the client has seen. Keep the read cursor on that ID.
      let message = liveMessage;
      if (!message) {
        const [tombstone] = await tx
          .select({
            id: messageTombstones.id,
            createdAt: sql<string>`${messageTombstones.createdAt}::text`,
          })
          .from(messageTombstones)
          .where(
            and(
              eq(messageTombstones.id, messageId),
              eq(messageTombstones.conversationId, conversationId),
              notExists(
                tx
                  .select({ messageId: messageHiddenForUsers.messageId })
                  .from(messageHiddenForUsers)
                  .where(
                    and(
                      eq(messageHiddenForUsers.messageId, messageTombstones.id),
                      eq(messageHiddenForUsers.userId, userId),
                    ),
                  ),
              ),
            ),
          )
          .limit(1);
        message = tombstone;
      }
      if (
        !message ||
        (participant.historyBoundaryMessageId && !participant.historyBoundaryCreatedAt)
      ) {
        throw new BusinessError("BAD_REQUEST");
      }
      if (
        participant.historyBoundaryMessageId &&
        participant.historyBoundaryCreatedAt &&
        (message.createdAt < participant.historyBoundaryCreatedAt ||
          (message.createdAt === participant.historyBoundaryCreatedAt &&
            message.id <= participant.historyBoundaryMessageId))
      ) {
        throw new BusinessError("BAD_REQUEST");
      }
      if (
        !participant.historyBoundaryMessageId &&
        !participant.historyBoundaryWasEmpty &&
        message.createdAt <= participant.joinedAt
      ) {
        throw new BusinessError("BAD_REQUEST");
      }
      if (participant.lastReadMessageId && !participant.lastReadMessageCreatedAt)
        throw new BusinessError("BAD_REQUEST");
      if (
        participant.lastReadMessageId &&
        participant.lastReadMessageCreatedAt &&
        (message.createdAt < participant.lastReadMessageCreatedAt ||
          (message.createdAt === participant.lastReadMessageCreatedAt &&
            message.id <= participant.lastReadMessageId))
      ) {
        return {
          lastReadMessageId: participant.lastReadMessageId,
          readAt: participant.readAt ?? new Date(participant.lastReadMessageCreatedAt),
        };
      }

      const [confirmed] = await tx
        .update(conversationParticipants)
        .set({
          lastReadMessageId: messageId,
          lastReadMessageCreatedAt: sql`${message.createdAt}::timestamptz`,
          lastReadAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .returning({
          lastReadMessageId: conversationParticipants.lastReadMessageId,
          readAt: conversationParticipants.lastReadAt,
        });
      if (!confirmed?.lastReadMessageId || !confirmed.readAt)
        throw new BusinessError("NOT_PARTICIPANT");
      return { lastReadMessageId: confirmed.lastReadMessageId, readAt: confirmed.readAt };
    });
  }

  async countUnread(conversationId: string, userId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, messages.conversationId),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .where(
        and(
          eq(messages.conversationId, conversationId),
          isNull(messages.deletedAt),
          ne(messages.kind, "CALL"),
          ne(messages.senderId, userId),
          sql`NOT EXISTS (SELECT 1 FROM message_hidden_for_users h WHERE h.message_id = ${messages.id} AND h.user_id = ${userId}::uuid)`,
          messageVisibleToParticipant(
            eq(messages.conversationId, conversationParticipants.conversationId),
          ),
          or(
            isNull(conversationParticipants.lastReadMessageId),
            and(
              // Sargable pre-filter so the (conversation_id, created_at) index can range-scan;
              // the ROW tie-break below keeps the counted rows byte-identical (>= because
              // rows sharing the last read's created_at but with a greater id still count).
              sql`${conversationParticipants.lastReadMessageCreatedAt} IS NOT NULL`,
              sql`${messages.createdAt} >= ${conversationParticipants.lastReadMessageCreatedAt}`,
              sql`ROW(${messages.createdAt}, ${messages.id}) > ROW(
                ${conversationParticipants.lastReadMessageCreatedAt},
                ${conversationParticipants.lastReadMessageId}
              )`,
            ),
          ),
        ),
      );

    return row?.count ?? 0;
  }

  async countUnreadByConversationIds(
    conversationIds: string[],
    userId: string,
  ): Promise<Map<string, number>> {
    if (conversationIds.length === 0) return new Map();
    const requestedIds = sql.join(
      conversationIds.map((conversationId) => sql`(${conversationId}::uuid)`),
      sql`, `,
    );
    const unreadMessageFilters = and(
      isNull(messages.deletedAt),
      ne(messages.kind, "CALL"),
      ne(messages.senderId, userId),
      sql`NOT EXISTS (SELECT 1 FROM message_hidden_for_users h WHERE h.message_id = ${messages.id} AND h.user_id = ${userId}::uuid)`,
      messageVisibleToParticipant(
        eq(messages.conversationId, conversationParticipants.conversationId),
      ),
    );
    const { rows } = await this.db.execute<{ conversationId: string; count: number }>(sql`
      SELECT conversation_participants.conversation_id AS "conversationId", unread.count
      FROM (VALUES ${requestedIds}) AS requested(conversation_id)
      INNER JOIN conversation_participants
        ON conversation_participants.conversation_id = requested.conversation_id
        AND conversation_participants.user_id = ${userId}::uuid
        AND conversation_participants.left_at IS NULL
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS count
        FROM (
          SELECT messages.id
          FROM messages
          WHERE
            ${and(
              eq(messages.conversationId, conversationParticipants.conversationId),
              isNull(conversationParticipants.lastReadMessageId),
              unreadMessageFilters,
            )}
          UNION ALL
          SELECT messages.id
          FROM messages
          WHERE
            ${and(
              eq(messages.conversationId, conversationParticipants.conversationId),
              sql`${conversationParticipants.lastReadMessageId} IS NOT NULL`,
              sql`${messages.createdAt} >= ${conversationParticipants.lastReadMessageCreatedAt}`,
              sql`ROW(${messages.createdAt}, ${messages.id}) > ROW(
                ${conversationParticipants.lastReadMessageCreatedAt},
                ${conversationParticipants.lastReadMessageId}
              )`,
              unreadMessageFilters,
            )}
        ) unread_messages
      ) unread
      WHERE unread.count > 0
    `);
    return new Map(rows.map((row) => [row.conversationId, Number(row.count)]));
  }

  async findPendingAvatarCleanupJobs(
    limit: number,
  ): Promise<
    Array<{ id: string; conversationId: string | null; objectKey: string; attempts: number }>
  > {
    return findPendingAvatarCleanupJobsInDb(this.db, limit);
  }

  async getGroupAvatarUrls(conversationIds: string[]): Promise<Map<string, string | null>> {
    return getGroupAvatarUrlsFromDb(this.db, conversationIds);
  }

  async completeAvatarCleanupJobs(ids: string[]): Promise<number> {
    return completeAvatarCleanupJobsInDb(this.db, ids);
  }

  async failAvatarCleanupJobs(
    entries: Array<{ id: string; attempts: number; error: string }>,
  ): Promise<void> {
    return failAvatarCleanupJobsInDb(this.db, entries);
  }
}
