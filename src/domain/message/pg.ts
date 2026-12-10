import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, asc, eq, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { get_env } from "../../helpers/index.js";
import { S3_PRESIGN_TTL_SECS } from "../../utils/cache/constants.js";
import { isForeignKeyViolation, isUniqueViolation } from "../../utils/errors/pg.js";
import { conversations, conversationParticipants } from "../conversation/schema.js";
import {
  messageNotHiddenForViewer,
  messageVisibleToParticipant,
} from "../conversation/visibility.js";
import { calls, callParticipants } from "../call/schema.js";
import { users } from "../user/schema.js";
import { friendships } from "../friend/schema.js";
import { DEFAULT_MESSAGE_PAGE_SIZE, MAX_MESSAGE_PAGE_SIZE } from "../pagination.constants.js";
import {
  ATTACHMENT_PREVIEW_TOKEN,
  MESSAGE_PREVIEW_LENGTH,
  MESSAGE_REVOKED_PREVIEW_TOKEN,
  MESSAGE_CLEANUP_SAFETY_SECS,
  MESSAGE_CLEANUP_LEASE_SECS,
  MESSAGE_CLEANUP_MAX_ATTEMPTS,
  MESSAGE_CLEANUP_REFERENCE_DELAY_SECS,
  MESSAGE_CLEANUP_RETRY_BASE_SECS,
  MESSAGE_CLEANUP_RETRY_MAX_SECS,
  STORY_REACTION_PREVIEW_TOKEN,
} from "./constants.js";
import type {
  AttachmentInsertData,
  AttachmentResponseSource,
  CreatedMessageResult,
  MessageReactionResult,
  MessageRepository,
  MessageTimelineResult,
  MessageWithAttachments,
  ReactionResponseSource,
  ReplyAttachmentSource,
  ReplyTargetMessage,
} from "./repository.js";
import type { StoryPreview } from "../story/types.js";

import {
  type Message,
  type MessageAttachment,
  type MessageTombstone,
  type MessageCleanupJob,
  type MessageKind,
  messageAttachments,
  messageCleanupJobs,
  messageHiddenForUsers,
  messageReactions,
  messageTombstones,
  messages,
} from "./schema.js";
import { groupReactions } from "./dto/mapper.js";
import {
  appendTimelineChanges,
  messageSyncRevision,
  readTimelineChangePage,
  snapshotSyncCursor,
} from "./sync.pg.js";

const MAX_TIMELINE_TRANSACTION_ATTEMPTS = 3;

// Only 40001 is retryable here: this read takes its single lock (the membership
// FOR SHARE) first and never waits on another lock, so 40P01 deadlock cannot
// occur. Widen the predicate if a second locking statement is ever added.
function isSerializationFailure(error: unknown): boolean {
  const cause =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  const code =
    (typeof error === "object" && error !== null && "code" in error ? error.code : undefined) ??
    (typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined);
  return code === "40001";
}

function revokedMessage(
  row: Pick<
    MessageTombstone,
    "id" | "conversationId" | "senderId" | "kind" | "createdAt" | "deletedAt"
  >,
): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    senderId: row.senderId,
    kind: row.kind,
    body: null,
    replyToId: null,
    storyId: null,
    callId: null,
    storyPreview: null,
    clientMsgId: null,
    isForwarded: false,
    editedAt: null,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
  };
}

function revokedCategory(
  kind: MessageKind,
  attachments: Array<Pick<MessageAttachment, "kind">>,
): MessageTombstone["contentCategory"] {
  if (kind === "STORY_REPLY" || kind === "STORY_REACTION") return "STORY";
  if (attachments.length > 0) {
    return attachments.every((attachment) => attachment.kind === "AUDIO") ? "VOICE" : "ATTACHMENT";
  }
  if (kind === "AUDIO") return "VOICE";
  if (["IMAGE", "VIDEO", "FILE"].includes(kind)) return "ATTACHMENT";
  return kind === "TEXT" ? "MESSAGE" : "UNKNOWN";
}

/** Transaction handle handed to `db.transaction` callbacks. */
type DbTx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

/**
 * Conversation inbox preview. A story reaction carries the emoji as its body,
 * which is meaningless out of context — it is stored as a stable marker the
 * client localizes, like the attachment marker.
 */
function toConversationPreview(kind: Message["kind"], body: string | null): string {
  if (kind === "STORY_REACTION") return STORY_REACTION_PREVIEW_TOKEN;
  return body ? body.slice(0, MESSAGE_PREVIEW_LENGTH) : ATTACHMENT_PREVIEW_TOKEN;
}

// Send/retry, write-miss and mutation callers require the complete message source.
const messageColumns = {
  id: messages.id,
  conversationId: messages.conversationId,
  senderId: messages.senderId,
  kind: messages.kind,
  body: messages.body,
  replyToId: messages.replyToId,
  storyId: messages.storyId,
  callId: messages.callId,
  storyPreview: messages.storyPreview,
  clientMsgId: messages.clientMsgId,
  isForwarded: messages.isForwarded,
  createdAt: messages.createdAt,
  editedAt: messages.editedAt,
  deletedAt: messages.deletedAt,
};

// Attachment domain callers also need bucket/checksum for forwarding and cleanup.
const attachmentColumns = {
  id: messageAttachments.id,
  messageId: messageAttachments.messageId,
  kind: messageAttachments.kind,
  bucket: messageAttachments.bucket,
  objectKey: messageAttachments.objectKey,
  fileName: messageAttachments.fileName,
  mimeType: messageAttachments.mimeType,
  sizeBytes: messageAttachments.sizeBytes,
  width: messageAttachments.width,
  height: messageAttachments.height,
  durationMs: messageAttachments.durationMs,
  checksum: messageAttachments.checksum,
  createdAt: messageAttachments.createdAt,
};

const revokedColumns = {
  id: messageTombstones.id,
  conversationId: messageTombstones.conversationId,
  senderId: messageTombstones.senderId,
  kind: messageTombstones.kind,
  createdAt: messageTombstones.createdAt,
  deletedAt: messageTombstones.deletedAt,
};

const messageCallColumns = {
  id: calls.id,
  kind: calls.kind,
  callerId: calls.callerId,
  calleeId: calls.calleeId,
  media: calls.media,
  status: calls.status,
  startedAt: calls.startedAt,
  answeredAt: calls.answeredAt,
  endedAt: calls.endedAt,
  endReason: calls.endReason,
  durationSecs: calls.durationSecs,
  joinedCount: sql<number>`CASE WHEN ${calls.kind} = 'GROUP' THEN (SELECT count(*)::int FROM ${callParticipants} WHERE ${callParticipants.callId} = ${calls.id} AND ${callParticipants.state} = 'JOINED') ELSE 0 END`,
  hostUserId: sql<
    string | null
  >`CASE WHEN ${calls.kind} = 'GROUP' THEN (SELECT ${callParticipants.userId} FROM ${callParticipants} WHERE ${callParticipants.callId} = ${calls.id} AND ${callParticipants.isHost} LIMIT 1) ELSE NULL END`,
};

@Injectable()
export class MessagePgRepository implements MessageRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findSenderProfiles(senderIds: string[]) {
    if (senderIds.length === 0) return [];
    return this.db
      .select({
        id: users.id,
        username: users.username,
        fullName: users.fullName,
        avatarUrl: users.avatarUrl,
      })
      .from(users)
      .where(inArray(users.id, [...new Set(senderIds)]));
  }

  private async findExistingByClientMsgId(
    db: Pick<DrizzleDb, "select">,
    messageData: {
      conversationId: string;
      senderId: string;
      clientMsgId: string;
    },
  ): Promise<CreatedMessageResult | null> {
    const [existing] = await db
      .select(messageColumns)
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, messageData.conversationId),
          eq(messages.senderId, messageData.senderId),
          eq(messages.clientMsgId, messageData.clientMsgId),
        ),
      )
      .limit(1);
    if (!existing) return null;
    const existingAttachments = await db
      .select(attachmentColumns)
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, existing.id));
    return { message: { ...existing, attachments: existingAttachments }, isNew: false };
  }

  async createMessageWithConversationUpdate(messageData: {
    conversationId: string;
    senderId: string;
    body?: string | null;
    kind?:
      | "TEXT"
      | "IMAGE"
      | "VIDEO"
      | "AUDIO"
      | "FILE"
      | "SYSTEM"
      | "STORY_REPLY"
      | "STORY_REACTION";
    clientMsgId?: string | null;
    replyToId?: string | null;
    requiredFriendship?: { userAId: string; userBId: string };
    storyId?: string | null;
    storyPreview?: StoryPreview | null;
    attachments?: AttachmentInsertData[];
    isForwarded?: boolean;
    forwardSourceMessageId?: string;
  }): Promise<CreatedMessageResult> {
    try {
      return await this.db.transaction(async (tx) => {
        const [conversation] = await tx
          .select({ kind: conversations.kind })
          .from(conversations)
          .where(eq(conversations.id, messageData.conversationId))
          .for("update")
          .limit(1);
        if (!conversation) throw new BusinessError("CONVERSATION_NOT_FOUND");
        const [participant] = await tx
          .select({ leftAt: conversationParticipants.leftAt })
          .from(conversationParticipants)
          .where(
            and(
              eq(conversationParticipants.conversationId, messageData.conversationId),
              eq(conversationParticipants.userId, messageData.senderId),
            ),
          )
          .for("share")
          .limit(1);
        if (!participant || participant.leftAt) throw new BusinessError("NOT_PARTICIPANT");
        if (messageData.requiredFriendship) {
          const [userLow, userHigh] = [
            messageData.requiredFriendship.userAId,
            messageData.requiredFriendship.userBId,
          ].sort();
          const [relation] = await tx
            .select({ status: friendships.status })
            .from(friendships)
            .where(and(eq(friendships.userLow, userLow), eq(friendships.userHigh, userHigh)))
            .for("share")
            .limit(1);

          if (relation?.status === "BLOCKED") throw new BusinessError("USER_BLOCKED");
          if (relation?.status !== "ACCEPTED") throw new BusinessError("FRIENDSHIP_REQUIRED");
        }

        if (messageData.clientMsgId) {
          const [revokedRetry] = await tx
            .select(revokedColumns)
            .from(messageTombstones)
            .where(
              and(
                eq(messageTombstones.conversationId, messageData.conversationId),
                eq(messageTombstones.senderId, messageData.senderId),
                eq(messageTombstones.clientMsgId, messageData.clientMsgId),
              ),
            )
            .limit(1);
          if (revokedRetry) return { message: revokedMessage(revokedRetry), isNew: false };
        }

        if (messageData.forwardSourceMessageId) {
          const [source] = await tx
            .select({ id: messages.id })
            .from(messages)
            .innerJoin(
              conversationParticipants,
              and(
                eq(conversationParticipants.conversationId, messages.conversationId),
                eq(conversationParticipants.userId, messageData.senderId),
                isNull(conversationParticipants.leftAt),
              ),
            )
            .where(
              and(
                eq(messages.id, messageData.forwardSourceMessageId),
                isNull(messages.deletedAt),
                messageVisibleToParticipant(
                  eq(messages.conversationId, conversationParticipants.conversationId),
                ),
                notExists(
                  tx
                    .select({ messageId: messageHiddenForUsers.messageId })
                    .from(messageHiddenForUsers)
                    .where(
                      and(
                        eq(messageHiddenForUsers.messageId, messages.id),
                        eq(messageHiddenForUsers.userId, messageData.senderId),
                      ),
                    ),
                ),
              ),
            )
            .for("share")
            .limit(1);
          if (!source) throw new BusinessError("MESSAGE_REVOKED");
        }

        // 1. Insert the message. The partial unique index on clientMsgId
        // swallows duplicate retries, so the happy path skips a pre-check
        // round trip; a swallowed insert resolves the existing row below.
        const [newMsg] = await tx
          .insert(messages)
          .values({
            conversationId: messageData.conversationId,
            senderId: messageData.senderId,
            body: messageData.body ?? null,
            kind: messageData.kind ?? "TEXT",
            clientMsgId: messageData.clientMsgId ?? null,
            replyToId: messageData.replyToId ?? null,
            storyId: messageData.storyId ?? null,
            storyPreview: messageData.storyPreview ?? null,
            isForwarded: messageData.isForwarded ?? false,
            createdAt: sql`GREATEST(clock_timestamp(), COALESCE((SELECT MAX(created_at) + interval '1 microsecond' FROM messages WHERE conversation_id = ${messageData.conversationId}), clock_timestamp()))`,
          })
          .onConflictDoNothing({
            target: [messages.conversationId, messages.senderId, messages.clientMsgId],
            where: sql`${messages.clientMsgId} IS NOT NULL`,
          })
          .returning(messageColumns);

        if (!newMsg) {
          if (messageData.clientMsgId) {
            const existing = await this.findExistingByClientMsgId(tx, {
              conversationId: messageData.conversationId,
              senderId: messageData.senderId,
              clientMsgId: messageData.clientMsgId,
            });
            if (existing) return existing;
          }
          throw new BusinessError("CONFLICT");
        }

        let insertedAttachments: MessageAttachment[] | undefined;
        if (messageData.attachments && messageData.attachments.length > 0) {
          const keys = messageData.attachments.map((attachment) => attachment.objectKey);
          const bucket = messageData.attachments[0]!.bucket;
          if (new Set(keys).size !== keys.length) throw new BusinessError("INVALID_OBJECT_KEY");
          if (messageData.attachments.some((attachment) => attachment.bucket !== bucket))
            throw new BusinessError("INVALID_OBJECT_KEY");
          for (const key of [...new Set(keys)].sort()) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended(${bucket + ":" + key}, 0))`,
            );
          }
          const [existingObjectReference] = await tx
            .select({ id: messageAttachments.id })
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.bucket, bucket),
                inArray(messageAttachments.objectKey, keys),
              ),
            )
            .limit(1);
          if (existingObjectReference) {
            if (
              !messageData.forwardSourceMessageId ||
              get_env("MESSAGE_COPY_ON_FORWARD_ENABLED", "false") === "true"
            )
              throw new BusinessError("INVALID_OBJECT_KEY");
            const sourceAttachments = await tx
              .select({ objectKey: messageAttachments.objectKey })
              .from(messageAttachments)
              .where(
                and(
                  eq(messageAttachments.messageId, messageData.forwardSourceMessageId),
                  eq(messageAttachments.bucket, bucket),
                  inArray(messageAttachments.objectKey, keys),
                ),
              );
            if (sourceAttachments.length !== keys.length)
              throw new BusinessError("INVALID_OBJECT_KEY");
          }
          const candidates = await tx
            .select({ purpose: messageCleanupJobs.purpose, status: messageCleanupJobs.status })
            .from(messageCleanupJobs)
            .where(
              and(
                eq(messageCleanupJobs.bucket, bucket),
                inArray(messageCleanupJobs.objectKey, keys),
              ),
            )
            .for("update");
          if (
            candidates.some(
              (candidate) => candidate.purpose === "REVOKE" || candidate.status === "PROCESSING",
            )
          )
            throw new BusinessError("INVALID_OBJECT_KEY");
          insertedAttachments = await tx
            .insert(messageAttachments)
            .values(
              messageData.attachments.map((att) => ({
                messageId: newMsg.id,
                kind: att.kind ?? "FILE",
                bucket: att.bucket,
                objectKey: att.objectKey,
                fileName: att.fileName,
                mimeType: att.mimeType,
                sizeBytes: att.sizeBytes,
                width: att.width ?? null,
                height: att.height ?? null,
                durationMs: att.durationMs ?? null,
                checksum: att.checksum ?? null,
              })),
            )
            .returning(attachmentColumns);
          await tx
            .update(messageCleanupJobs)
            .set({ status: "COMPLETE", leaseUntil: null, updatedAt: sql`now()` })
            .where(
              and(
                eq(messageCleanupJobs.bucket, bucket),
                inArray(messageCleanupJobs.objectKey, keys),
                eq(messageCleanupJobs.purpose, "ORPHAN"),
              ),
            );
        }

        // 2. Atomically update parent conversation inbox fields
        const preview = toConversationPreview(newMsg.kind, newMsg.body);
        const newMessageAt = sql`(SELECT created_at FROM messages WHERE id = ${newMsg.id}::uuid)`;
        const isLatest = sql`(${conversations.lastMessageAt} IS NULL
          OR ${conversations.lastMessageAt} < ${newMessageAt}
          OR (${conversations.lastMessageAt} = ${newMessageAt}
            AND ${conversations.lastMessageId} < ${newMsg.id}::uuid))`;
        await tx
          .update(conversations)
          .set({
            unreadRevision: sql`${conversations.unreadRevision} + 1`,
            lastMessageId: sql`CASE WHEN ${isLatest} THEN ${newMsg.id}::uuid ELSE ${conversations.lastMessageId} END`,
            lastMessageAt: sql`CASE WHEN ${isLatest} THEN ${newMessageAt} ELSE ${conversations.lastMessageAt} END`,
            lastMessagePreview: sql`CASE WHEN ${isLatest} THEN ${preview} ELSE ${conversations.lastMessagePreview} END`,
            updatedAt: sql`CASE WHEN ${isLatest} THEN now() ELSE ${conversations.updatedAt} END`,
          })
          .where(eq(conversations.id, messageData.conversationId));

        await appendTimelineChanges(tx, newMsg.conversationId, [
          { id: newMsg.id, kind: "created" },
        ]);
        return {
          message: insertedAttachments ? { ...newMsg, attachments: insertedAttachments } : newMsg,
          isNew: true,
        };
      });
    } catch (err: unknown) {
      if (messageData.clientMsgId && isUniqueViolation(err, "messages_client_msg_uq")) {
        const existing = await this.findExistingByClientMsgId(this.db, {
          conversationId: messageData.conversationId,
          senderId: messageData.senderId,
          clientMsgId: messageData.clientMsgId,
        });
        if (existing) return existing;
        throw new BusinessError("CONFLICT");
      }
      if (isForeignKeyViolation(err)) {
        throw new BusinessError("BAD_REQUEST");
      }
      throw err;
    }
  }

  async findTimeline(
    conversationId: string,
    viewerId: string,
    cursor?: string,
    limit = DEFAULT_MESSAGE_PAGE_SIZE,
    after?: string,
    syncCursor?: string,
  ): Promise<MessageTimelineResult> {
    const queryLimit = Math.min(Math.max(limit, 1), MAX_MESSAGE_PAGE_SIZE);
    const readsSyncCursor = syncCursor !== undefined || (!cursor && !after);

    if (!viewerId) return { items: [], hasMore: false, authorized: false };
    // Keep the membership row stable until the content and attachments have
    // been loaded. A concurrent removal must not land between the two reads.
    const readTimeline = () =>
      this.db.transaction(
        async (tx) => {
          const [membership] = await tx
            .select({
              id: conversationParticipants.conversationId,
              joinGeneration: conversationParticipants.joinGeneration,
              revision: readsSyncCursor ? messageSyncRevision(conversationId) : sql<string>`'0'`,
            })
            .from(conversationParticipants)
            .where(
              and(
                eq(conversationParticipants.conversationId, conversationId),
                eq(conversationParticipants.userId, viewerId),
                isNull(conversationParticipants.leftAt),
              ),
            )
            .for("share")
            .limit(1);
          if (!membership) {
            return { items: [], hasMore: false, authorized: false };
          }

          const scope = { conversationId, viewerId, ...membership };
          const delta =
            syncCursor === undefined
              ? undefined
              : await readTimelineChangePage(tx, scope, syncCursor, queryLimit);
          if (syncCursor !== undefined && !delta) {
            return { items: [], hasMore: false, authorized: true, resetRequired: true };
          }
          if (delta && delta.ids.length === 0) {
            return {
              items: [],
              authorized: true,
              hasMore: delta.hasMore,
              syncCursor: delta.syncCursor,
              createdIds: [],
              removedIds: delta.removedIds,
            };
          }
          const changedIds = delta
            ? sql.join(
                delta.ids.map((id) => sql`${id}::uuid`),
                sql`, `,
              )
            : null;
          const anchorAt = (id: string) => sql`COALESCE(
      (SELECT created_at FROM messages WHERE id = ${id}::uuid AND conversation_id = ${conversationId}::uuid),
      (SELECT created_at FROM message_tombstones WHERE id = ${id}::uuid AND conversation_id = ${conversationId}::uuid)
    )`;
          const beforeMessageClause = cursor
            ? sql`AND ROW(m.created_at, m.id) < ROW(${anchorAt(cursor)}, ${cursor}::uuid)`
            : sql``;
          const beforeTombstoneClause = cursor
            ? sql`AND ROW(t.created_at, t.id) < ROW(${anchorAt(cursor)}, ${cursor}::uuid)`
            : sql``;
          const afterMessageClause = after
            ? sql`AND ROW(m.created_at, m.id) > ROW(${anchorAt(after)}, ${after}::uuid)`
            : sql``;
          const afterTombstoneClause = after
            ? sql`AND ROW(t.created_at, t.id) > ROW(${anchorAt(after)}, ${after}::uuid)`
            : sql``;
          const order = after ? sql`ASC NULLS FIRST` : sql`DESC NULLS LAST`;
          const visibleToViewer = (record: "m" | "t") =>
            messageVisibleToParticipant(
              sql`${sql.raw(`${record}.conversation_id`)} = cp.conversation_id`,
              {
                createdAt: sql.raw(`${record}.created_at`),
                id: sql.raw(`${record}.id`),
              },
              {
                messageId: sql`cp.history_boundary_message_id`,
                createdAt: sql`cp.history_boundary_created_at`,
                wasEmpty: sql`cp.history_boundary_was_empty`,
                joinedAt: sql`cp.joined_at`,
              },
            );
          const page = await tx.execute<{
            id: string;
            source: "message" | "tombstone";
            message_id: string | null;
            message_conversation_id: string | null;
            message_sender_id: string | null;
            message_kind: Message["kind"] | null;
            message_body: string | null;
            message_reply_to_id: string | null;
            message_story_id: string | null;
            message_call_id: string | null;
            message_story_preview: Message["storyPreview"] | null;
            message_client_msg_id: string | null;
            message_is_forwarded: boolean | null;
            message_edited_at: string | null;
            message_deleted_at: string | null;
            message_created_at: string | null;
            tombstone_id: string | null;
            tombstone_conversation_id: string | null;
            tombstone_sender_id: string | null;
            tombstone_kind: Message["kind"] | null;
            tombstone_created_at: string | null;
            tombstone_deleted_at: string | null;
          }>(sql`
      WITH feed AS (
        SELECT feed.id, feed.created_at, feed.source FROM (
        (SELECT m.id, m.created_at, 'message'::text AS source
        FROM messages m JOIN conversation_participants cp
          ON cp.conversation_id = m.conversation_id AND cp.user_id = ${viewerId}::uuid AND cp.left_at IS NULL
        WHERE m.conversation_id = ${conversationId}::uuid
          AND ${messageNotHiddenForViewer(sql`m.id`, sql`${viewerId}::uuid`)}
          AND ${visibleToViewer("m")}
          ${changedIds ? sql`AND m.id IN (${changedIds})` : sql``}
          ${beforeMessageClause} ${afterMessageClause}
        ORDER BY m.created_at ${order}, m.id ${order}
        LIMIT ${queryLimit + 1})
        UNION ALL
        (SELECT t.id, t.created_at, 'tombstone'::text AS source
        FROM message_tombstones t JOIN conversation_participants cp
          ON cp.conversation_id = t.conversation_id AND cp.user_id = ${viewerId}::uuid AND cp.left_at IS NULL
        WHERE t.conversation_id = ${conversationId}::uuid
          AND ${messageNotHiddenForViewer(sql`t.id`, sql`${viewerId}::uuid`)}
          AND ${visibleToViewer("t")}
          ${changedIds ? sql`AND t.id IN (${changedIds})` : sql``}
          ${beforeTombstoneClause} ${afterTombstoneClause}
        ORDER BY t.created_at ${order}, t.id ${order}
        LIMIT ${queryLimit + 1})
      ) feed
      ORDER BY feed.created_at ${order}, feed.id ${order}
      LIMIT ${queryLimit + 1}
      )
      SELECT feed.id, feed.source,
        m.id AS message_id,
        m.conversation_id AS message_conversation_id,
        m.sender_id AS message_sender_id,
        m.kind AS message_kind,
        m.body AS message_body,
        m.reply_to_id AS message_reply_to_id,
        m.story_id AS message_story_id,
        m.call_id AS message_call_id,
        m.story_preview AS message_story_preview,
        m.client_msg_id AS message_client_msg_id,
        m.is_forwarded AS message_is_forwarded,
        m.edited_at AS message_edited_at,
        m.deleted_at AS message_deleted_at,
        m.created_at AS message_created_at,
        t.id AS tombstone_id,
        t.conversation_id AS tombstone_conversation_id,
        t.sender_id AS tombstone_sender_id,
        t.kind AS tombstone_kind,
        t.created_at AS tombstone_created_at,
        t.deleted_at AS tombstone_deleted_at
      FROM feed
      LEFT JOIN messages m ON feed.source = 'message' AND m.id = feed.id
      LEFT JOIN message_tombstones t ON feed.source = 'tombstone' AND t.id = feed.id
      ORDER BY feed.created_at ${order}, feed.id ${order}
    `);
          const pageRows = page.rows;
          const hasMore = delta?.hasMore ?? pageRows.length > queryLimit;
          const selected = pageRows.slice(0, queryLimit);
          const items = selected.flatMap((row) => {
            if (row.message_id) {
              return [
                {
                  id: row.message_id,
                  conversationId: row.message_conversation_id!,
                  senderId: row.message_sender_id!,
                  kind: row.message_kind!,
                  body: row.message_body,
                  replyToId: row.message_reply_to_id,
                  storyId: row.message_story_id,
                  callId: row.message_call_id,
                  storyPreview: row.message_story_preview,
                  clientMsgId: row.message_client_msg_id,
                  isForwarded: row.message_is_forwarded!,
                  editedAt: row.message_edited_at ? new Date(row.message_edited_at) : null,
                  deletedAt: row.message_deleted_at ? new Date(row.message_deleted_at) : null,
                  // Raw execute returns pg text timestamps; normalize to Date so the
                  // timeline serializes ISO like every other endpoint.
                  createdAt: new Date(row.message_created_at!),
                } satisfies Message,
              ];
            }
            if (row.tombstone_id) {
              return [
                revokedMessage({
                  id: row.tombstone_id,
                  conversationId: row.tombstone_conversation_id!,
                  senderId: row.tombstone_sender_id!,
                  kind: row.tombstone_kind!,
                  createdAt: new Date(row.tombstone_created_at!),
                  deletedAt: new Date(row.tombstone_deleted_at!),
                }),
              ];
            }
            return [];
          });
          const nextCursor =
            !delta && hasMore && items.length > 0 ? items[items.length - 1].id : undefined;
          const visibleIds = new Set(items.map(({ id }) => id));
          const syncFields = delta
            ? {
                syncCursor: delta.syncCursor,
                createdIds: delta.createdIds.filter((id) => visibleIds.has(id)),
                removedIds: delta.removedIds,
              }
            : readsSyncCursor
              ? { syncCursor: snapshotSyncCursor(scope) }
              : {};

          if (items.length === 0) {
            return {
              items: [],
              nextCursor,
              hasMore,
              authorized: true,
              ...syncFields,
            };
          }

          const messageIds = items.filter((m) => !m.deletedAt).map((m) => m.id);
          if (messageIds.length === 0)
            return { items, nextCursor, hasMore, authorized: true, ...syncFields };
          const callIds = items.flatMap((message) => (message.callId ? [message.callId] : []));
          const details = await tx.execute<{
            detail_type: "attachment" | "reaction" | "call";
            message_id: string;
            id: string | null;
            kind: string | null;
            object_key: string | null;
            file_name: string | null;
            mime_type: string | null;
            size_bytes: number | string | null;
            width: number | null;
            height: number | null;
            duration_ms: number | null;
            user_id: string | null;
            emoji: string | null;
            conversation_id: string | null;
            caller_id: string | null;
            callee_id: string | null;
            media: string | null;
            status: string | null;
            started_at: Date | string | null;
            answered_at: Date | string | null;
            ended_at: Date | string | null;
            end_reason: string | null;
            duration_secs: number | null;
            call_kind: "DIRECT" | "GROUP" | null;
            joined_count: number | null;
            host_user_id: string | null;
          }>(sql`
        SELECT 'attachment'::text AS detail_type, message_attachments.message_id, message_attachments.id,
          message_attachments.kind::text AS kind, message_attachments.object_key,
          message_attachments.file_name, message_attachments.mime_type,
          message_attachments.size_bytes, message_attachments.width,
          message_attachments.height, message_attachments.duration_ms,
          NULL::uuid AS user_id, NULL::text AS emoji,
          NULL::uuid AS conversation_id, NULL::uuid AS caller_id, NULL::uuid AS callee_id,
          NULL::text AS media, NULL::text AS status,
          NULL::timestamptz AS started_at, NULL::timestamptz AS answered_at,
          NULL::timestamptz AS ended_at, NULL::text AS end_reason, NULL::integer AS duration_secs,
          NULL::text AS call_kind, NULL::integer AS joined_count, NULL::uuid AS host_user_id
        FROM message_attachments
        WHERE ${inArray(messageAttachments.messageId, messageIds)}
        UNION ALL
        SELECT 'reaction'::text, message_reactions.message_id, NULL::uuid,
          NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::bigint, NULL::integer, NULL::integer, NULL::integer,
          message_reactions.user_id, message_reactions.emoji,
          NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer,
          NULL::text, NULL::integer, NULL::uuid
        FROM message_reactions
        WHERE ${inArray(messageReactions.messageId, messageIds)}
        UNION ALL
        SELECT 'call'::text, calls.id, calls.id,
          NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::bigint, NULL::integer, NULL::integer, NULL::integer,
          NULL::uuid, NULL::text,
          calls.conversation_id, calls.caller_id, calls.callee_id,
          calls.media::text, calls.status::text, calls.started_at,
          calls.answered_at, calls.ended_at, calls.end_reason, calls.duration_secs,
          calls.kind::text, roster.joined_count, roster.host_user_id
        FROM calls
        LEFT JOIN (
          SELECT call_id, (count(*) FILTER (WHERE state = 'JOINED'))::int AS joined_count,
            (array_agg(user_id) FILTER (WHERE is_host))[1] AS host_user_id
          FROM call_participants WHERE ${inArray(callParticipants.callId, callIds)} GROUP BY call_id
        ) roster ON roster.call_id = calls.id
        WHERE ${inArray(calls.id, callIds)}
      `);

          const attachmentsByMessageId = new Map<string, AttachmentResponseSource[]>();
          const reactionsByMessageId = new Map<string, ReactionResponseSource[]>();
          const callsById = new Map<
            string,
            NonNullable<MessageWithAttachments["call"]> & { conversationId: string }
          >();
          for (const row of details.rows) {
            if (row.detail_type === "attachment") {
              const list = attachmentsByMessageId.get(row.message_id) ?? [];
              list.push({
                id: row.id!,
                messageId: row.message_id,
                kind: row.kind as AttachmentResponseSource["kind"],
                objectKey: row.object_key!,
                fileName: row.file_name!,
                mimeType: row.mime_type!,
                sizeBytes: Number(row.size_bytes),
                width: row.width,
                height: row.height,
                durationMs: row.duration_ms,
              });
              attachmentsByMessageId.set(row.message_id, list);
            } else if (row.detail_type === "reaction") {
              const list = reactionsByMessageId.get(row.message_id) ?? [];
              list.push({ messageId: row.message_id, userId: row.user_id!, emoji: row.emoji! });
              reactionsByMessageId.set(row.message_id, list);
            } else {
              callsById.set(row.id!, {
                id: row.id!,
                conversationId: row.conversation_id!,
                callerId: row.caller_id!,
                calleeId: row.callee_id,
                media: row.media as NonNullable<MessageWithAttachments["call"]>["media"],
                status: row.status as NonNullable<MessageWithAttachments["call"]>["status"],
                startedAt: new Date(row.started_at!),
                answeredAt: row.answered_at ? new Date(row.answered_at) : null,
                endedAt: row.ended_at ? new Date(row.ended_at) : null,
                endReason: row.end_reason,
                durationSecs: row.duration_secs,
                ...(row.call_kind === "GROUP" && {
                  kind: "GROUP" as const,
                  joinedCount: row.joined_count ?? 0,
                  hostUserId: row.host_user_id,
                }),
              });
            }
          }
          const itemsWithAttachments = items.map((m) => ({
            ...m,
            attachments: attachmentsByMessageId.get(m.id) ?? [],
            reactions: reactionsByMessageId.get(m.id) ?? [],
            call: m.callId ? callsById.get(m.callId) : undefined,
          }));

          return {
            items: itemsWithAttachments,
            nextCursor,
            hasMore,
            authorized: true,
            ...syncFields,
          };
        },
        { isolationLevel: "repeatable read" },
      );

    for (let attempt = 1; ; attempt++) {
      try {
        return await readTimeline();
      } catch (error) {
        if (attempt >= MAX_TIMELINE_TRANSACTION_ATTEMPTS || !isSerializationFailure(error)) {
          throw error;
        }
      }
    }
  }

  async hideForUser(
    messageId: string,
    userId: string,
  ): Promise<{ conversationId: string; inserted: boolean }> {
    return this.db.transaction(async (tx) => {
      const [live] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, messageId))
        .limit(1);
      // A transaction uses one pg client; do not run concurrent queries on it.
      const [tombstone] = live
        ? [undefined]
        : await tx
            .select({ conversationId: messageTombstones.conversationId })
            .from(messageTombstones)
            .where(eq(messageTombstones.id, messageId))
            .limit(1);
      const message = live ?? tombstone;
      if (!message) throw new BusinessError("MESSAGE_NOT_FOUND");

      const [conversation] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, message.conversationId), isNull(conversations.deletedAt)))
        .for("update")
        .limit(1);
      if (!conversation) throw new BusinessError("MESSAGE_NOT_FOUND");
      const [participant] = await tx
        .select({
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
            eq(conversationParticipants.conversationId, message.conversationId),
            eq(conversationParticipants.userId, userId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share")
        .limit(1);
      if (!participant) throw new BusinessError("MESSAGE_NOT_FOUND");

      // A revoke may replace the live row with a tombstone while this transaction
      // waits for the conversation lock, so resolve the current storage row again.
      const [currentLive] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, messageId))
        .limit(1);
      const [currentTombstone] = currentLive
        ? [undefined]
        : await tx
            .select({ conversationId: messageTombstones.conversationId })
            .from(messageTombstones)
            .where(eq(messageTombstones.id, messageId))
            .limit(1);
      if (!currentLive && !currentTombstone) throw new BusinessError("MESSAGE_NOT_FOUND");

      // Do not exclude an existing hidden row: DELETE /for-me is idempotent.
      const visible = messageVisibleToParticipant(
        sql`record.conversation_id = ${message.conversationId}::uuid`,
        { createdAt: sql.raw("record.created_at"), id: sql.raw("record.id") },
        {
          messageId: sql`${participant.historyBoundaryMessageId}::uuid`,
          createdAt: sql`${participant.historyBoundaryCreatedAt}::timestamptz`,
          wasEmpty: sql`${participant.historyBoundaryWasEmpty}`,
          joinedAt: sql`${participant.joinedAt}::timestamptz`,
        },
      );
      const eligibleTable = currentLive ? "messages" : "message_tombstones";
      const { rows: eligibleRows } = await tx.execute<{ id: string }>(sql`
        SELECT record.id FROM ${sql.raw(eligibleTable)} record
        WHERE record.id = ${messageId}::uuid AND ${visible}
        FOR SHARE
      `);
      const [eligible] = eligibleRows;
      if (!eligible) throw new BusinessError("MESSAGE_NOT_FOUND");

      const [inserted] = await tx
        .insert(messageHiddenForUsers)
        .values({ messageId, userId })
        .onConflictDoNothing()
        .returning({ messageId: messageHiddenForUsers.messageId });
      if (inserted) {
        await tx
          .update(conversations)
          .set({ unreadRevision: sql`${conversations.unreadRevision} + 1` })
          .where(eq(conversations.id, message.conversationId));
        await appendTimelineChanges(tx, message.conversationId, [
          { id: messageId, kind: "hidden", viewerId: userId },
        ]);
      }
      return { conversationId: message.conversationId, inserted: Boolean(inserted) };
    });
  }

  async findReplyTargets(
    conversationId: string,
    messageIds: string[],
    viewerId: string,
  ): Promise<ReplyTargetMessage[]> {
    if (messageIds.length === 0 || !viewerId) return [];
    return this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, viewerId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share")
        .limit(1);
      if (!membership) return [];

      const targetRows = await tx
        .select({
          id: messages.id,
          senderId: messages.senderId,
          kind: messages.kind,
          body: messages.body,
          deletedAt: messages.deletedAt,
          storyPreview: messages.storyPreview,
        })
        .from(messages)
        .innerJoin(
          conversationParticipants,
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, viewerId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .where(
          and(
            eq(messages.conversationId, conversationId),
            inArray(messages.id, messageIds),
            notExists(
              tx
                .select({ messageId: messageHiddenForUsers.messageId })
                .from(messageHiddenForUsers)
                .where(
                  and(
                    eq(messageHiddenForUsers.messageId, messages.id),
                    eq(messageHiddenForUsers.userId, viewerId),
                  ),
                ),
            ),
            messageVisibleToParticipant(
              eq(messages.conversationId, conversationParticipants.conversationId),
            ),
          ),
        );

      const tombstoneRows = await tx
        .select({
          message_tombstones: {
            id: messageTombstones.id,
            senderId: messageTombstones.senderId,
            kind: messageTombstones.kind,
            deletedAt: messageTombstones.deletedAt,
            contentCategory: messageTombstones.contentCategory,
          },
        })
        .from(messageTombstones)
        .innerJoin(
          conversationParticipants,
          and(
            eq(conversationParticipants.conversationId, conversationId),
            eq(conversationParticipants.userId, viewerId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .where(
          and(
            eq(messageTombstones.conversationId, conversationId),
            inArray(messageTombstones.id, messageIds),
            notExists(
              tx
                .select({ messageId: messageHiddenForUsers.messageId })
                .from(messageHiddenForUsers)
                .where(
                  and(
                    eq(messageHiddenForUsers.messageId, messageTombstones.id),
                    eq(messageHiddenForUsers.userId, viewerId),
                  ),
                ),
            ),
            messageVisibleToParticipant(
              eq(messageTombstones.conversationId, conversationParticipants.conversationId),
              { createdAt: sql`${messageTombstones.createdAt}`, id: sql`${messageTombstones.id}` },
            ),
          ),
        );

      if (targetRows.length === 0)
        return tombstoneRows.map(({ message_tombstones: row }) => ({
          id: row.id,
          senderId: row.senderId,
          kind: row.kind,
          body: null,
          deletedAt: row.deletedAt,
          storyPreview: null,
          contentCategory: row.contentCategory,
        }));

      const targetIds = targetRows.map((r) => r.id);
      const attachmentRows = await tx
        .select({
          id: messageAttachments.id,
          messageId: messageAttachments.messageId,
          kind: messageAttachments.kind,
          objectKey: messageAttachments.objectKey,
          fileName: messageAttachments.fileName,
          mimeType: messageAttachments.mimeType,
          width: messageAttachments.width,
          height: messageAttachments.height,
          durationMs: messageAttachments.durationMs,
        })
        .from(messageAttachments)
        .where(inArray(messageAttachments.messageId, targetIds))
        .orderBy(asc(messageAttachments.createdAt), asc(messageAttachments.id));

      const attachmentsByMessageId = new Map<string, ReplyAttachmentSource[]>();
      for (const att of attachmentRows) {
        const list = attachmentsByMessageId.get(att.messageId) ?? [];
        list.push(att);
        attachmentsByMessageId.set(att.messageId, list);
      }

      return [
        ...targetRows.map((row) => ({
          ...row,
          attachments: attachmentsByMessageId.get(row.id) ?? [],
        })),
        ...tombstoneRows.map(({ message_tombstones: row }) => ({
          id: row.id,
          senderId: row.senderId,
          kind: row.kind,
          body: null,
          deletedAt: row.deletedAt,
          storyPreview: null,
          contentCategory: row.contentCategory,
        })),
      ];
    });
  }

  async findById(messageId: string, includeDetails = true): Promise<MessageWithAttachments | null> {
    const [msg] = await this.db
      .select(messageColumns)
      .from(messages)
      .where(eq(messages.id, messageId))
      .limit(1);
    if (!msg) {
      const [tombstone] = await this.db
        .select(revokedColumns)
        .from(messageTombstones)
        .where(eq(messageTombstones.id, messageId))
        .limit(1);
      return tombstone ? revokedMessage(tombstone) : null;
    }
    if (!includeDetails) return msg;
    const [attachments, reactions, call] = await Promise.all([
      this.db
        .select(attachmentColumns)
        .from(messageAttachments)
        .where(eq(messageAttachments.messageId, messageId)),
      this.db
        .select({
          messageId: messageReactions.messageId,
          userId: messageReactions.userId,
          emoji: messageReactions.emoji,
        })
        .from(messageReactions)
        .where(eq(messageReactions.messageId, messageId)),
      msg.callId
        ? this.db.select(messageCallColumns).from(calls).where(eq(calls.id, msg.callId)).limit(1)
        : [],
    ]);
    return { ...msg, attachments, reactions, call: call[0] };
  }

  async resolveWriteMiss(
    messageId: string,
    userId: string,
    conversationId: string,
  ): Promise<Message | null> {
    const [msg] = await this.db
      .select({ message: messageColumns })
      .from(messages)
      .innerJoin(
        conversationParticipants,
        and(
          eq(conversationParticipants.conversationId, messages.conversationId),
          eq(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
          messageVisibleToParticipant(
            eq(messages.conversationId, conversationParticipants.conversationId),
          ),
        ),
      )
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.conversationId, conversationId),
          eq(messages.senderId, userId),
        ),
      )
      .limit(1);
    return msg?.message ?? null;
  }

  async updateBody(messageId: string, senderId: string, body: string): Promise<Message | null> {
    return await this.db.transaction(async (tx) => {
      const [message] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, messageId))
        .limit(1);
      if (!message) return null;
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, message.conversationId))
        .for("update")
        .limit(1);
      const [participant] = await tx
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, message.conversationId),
            eq(conversationParticipants.userId, senderId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share")
        .limit(1);
      if (!participant) return null;

      const [updated] = await tx
        .update(messages)
        .set({
          body,
          editedAt: sql`now()`,
        })
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.senderId, senderId),
            ne(messages.kind, "CALL"),
            isNull(messages.deletedAt),
          ),
        )
        .returning(messageColumns);

      if (!updated) return null;

      // Update conversation preview if this is the last message
      const preview = updated.body
        ? updated.body.slice(0, MESSAGE_PREVIEW_LENGTH)
        : ATTACHMENT_PREVIEW_TOKEN;
      await tx
        .update(conversations)
        .set({
          lastMessagePreview: preview,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(conversations.id, updated.conversationId),
            eq(conversations.lastMessageId, messageId),
          ),
        );

      await appendTimelineChanges(tx, updated.conversationId, [
        { id: updated.id, kind: "updated" },
      ]);
      return updated;
    });
  }

  async softDelete(messageId: string, senderId: string): Promise<Message | null> {
    if (get_env("MESSAGE_HARD_REVOKE_ENABLED", "false") === "true") {
      if (
        get_env("MESSAGE_COPY_ON_FORWARD_ENABLED", "false") !== "true" ||
        get_env("MESSAGE_SHARED_KEYS_VERIFIED", "false") !== "true"
      )
        throw new BusinessError("CONFLICT");
      return this.hardRevoke(messageId, senderId);
    }
    return await this.db.transaction(async (tx) => {
      const [message] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, messageId))
        .limit(1);
      if (!message) return null;
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, message.conversationId))
        .for("update")
        .limit(1);
      const [participant] = await tx
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, message.conversationId),
            eq(conversationParticipants.userId, senderId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share")
        .limit(1);
      if (!participant) return null;

      const [deleted] = await tx
        .update(messages)
        .set({
          deletedAt: sql`now()`,
        })
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.senderId, senderId),
            isNull(messages.deletedAt),
          ),
        )
        .returning(messageColumns);

      if (!deleted) return null;

      // A revoked message changes unread counts even when it is not the last message.
      await tx
        .update(conversations)
        .set({
          unreadRevision: sql`${conversations.unreadRevision} + 1`,
          lastMessagePreview: sql`CASE WHEN ${conversations.lastMessageId} = ${messageId}::uuid THEN ${MESSAGE_REVOKED_PREVIEW_TOKEN} ELSE ${conversations.lastMessagePreview} END`,
          updatedAt: sql`CASE WHEN ${conversations.lastMessageId} = ${messageId}::uuid THEN now() ELSE ${conversations.updatedAt} END`,
        })
        .where(eq(conversations.id, deleted.conversationId));

      await appendTimelineChanges(tx, deleted.conversationId, [
        { id: deleted.id, kind: "updated" },
      ]);
      return deleted;
    });
  }

  async queueCleanupCandidates(bucket: string, objectKeys: string[]): Promise<void> {
    if (objectKeys.length === 0) return;
    const graceSecs =
      Number(get_env("S3_PRESIGN_TTL_SECS", String(S3_PRESIGN_TTL_SECS))) +
      MESSAGE_CLEANUP_SAFETY_SECS;
    const notBefore = new Date(Date.now() + graceSecs * 1000);
    await this.db
      .insert(messageCleanupJobs)
      .values([...new Set(objectKeys)].map((objectKey) => ({ bucket, objectKey, notBefore })))
      .onConflictDoNothing();
  }

  async claimCleanupJobs(limit: number): Promise<MessageCleanupJob[]> {
    const result = await this.db.execute<MessageCleanupJob>(sql`
      WITH candidates AS (
        SELECT id FROM message_cleanup_jobs
        WHERE ((status IN ('PENDING', 'FAILED') AND not_before <= now())
          OR (status = 'PROCESSING' AND lease_until < now()))
          AND attempts < ${MESSAGE_CLEANUP_MAX_ATTEMPTS}
        ORDER BY not_before, id FOR UPDATE SKIP LOCKED LIMIT ${limit}
      )
      UPDATE message_cleanup_jobs job
      SET status = 'PROCESSING', attempts = attempts + 1,
          lease_until = now() + ${MESSAGE_CLEANUP_LEASE_SECS} * interval '1 second',
          updated_at = now()
      FROM candidates WHERE job.id = candidates.id
      RETURNING job.id, job.bucket, job.object_key AS "objectKey", job.status,
        job.attempts, job.not_before AS "notBefore", job.lease_until AS "leaseUntil",
        job.last_error AS "lastError", job.created_at AS "createdAt", job.updated_at AS "updatedAt"
    `);
    return result.rows;
  }

  async hasLiveObjectReference(bucket: string, objectKey: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: messageAttachments.id })
      .from(messageAttachments)
      .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
      .where(
        and(
          eq(messageAttachments.bucket, bucket),
          eq(messageAttachments.objectKey, objectKey),
          isNull(messages.deletedAt),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async finishCleanupJob(id: string): Promise<void> {
    await this.db
      .update(messageCleanupJobs)
      .set({ status: "COMPLETE", leaseUntil: null, lastError: null, updatedAt: sql`now()` })
      .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
  }

  async deferCleanupJob(id: string): Promise<void> {
    await this.db
      .update(messageCleanupJobs)
      .set({
        status: "PENDING",
        attempts: 0,
        leaseUntil: null,
        notBefore: sql`now() + ${MESSAGE_CLEANUP_REFERENCE_DELAY_SECS} * interval '1 second'`,
        lastError: "OBJECT_STILL_REFERENCED",
        updatedAt: sql`now()`,
      })
      .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
  }

  async failCleanupJob(id: string, reason: string): Promise<void> {
    await this.db
      .update(messageCleanupJobs)
      .set({
        status: "FAILED",
        leaseUntil: null,
        notBefore: sql`now() + LEAST(${MESSAGE_CLEANUP_RETRY_MAX_SECS}, ${MESSAGE_CLEANUP_RETRY_BASE_SECS} * power(2, LEAST(${messageCleanupJobs.attempts}, 6))) * interval '1 second'`,
        lastError: reason.slice(0, 100),
        updatedAt: sql`now()`,
      })
      .where(and(eq(messageCleanupJobs.id, id), eq(messageCleanupJobs.status, "PROCESSING")));
  }

  async cleanupJobHealth(): Promise<{ pending: number; failed: number; exhausted: number }> {
    const result = await this.db.execute<{
      pending: number;
      failed: number;
      exhausted: number;
    }>(sql`
      SELECT
        count(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING'))::int AS pending,
        count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
        count(*) FILTER (WHERE status <> 'COMPLETE' AND attempts >= ${MESSAGE_CLEANUP_MAX_ATTEMPTS})::int AS exhausted
      FROM message_cleanup_jobs
    `);
    return result.rows[0] ?? { pending: 0, failed: 0, exhausted: 0 };
  }

  async findSharedAttachmentReferences(limit: number): Promise<
    Array<{
      id: string;
      bucket: string;
      objectKey: string;
      messageId: string;
      conversationId: string;
      senderId: string;
      sizeBytes: number;
    }>
  > {
    const result = await this.db.execute<{
      id: string;
      bucket: string;
      objectKey: string;
      messageId: string;
      conversationId: string;
      senderId: string;
      sizeBytes: string;
    }>(sql`
      SELECT candidate.id, candidate.bucket, candidate."objectKey", candidate."messageId",
        candidate."conversationId", candidate."senderId", candidate."sizeBytes" FROM (
        SELECT a2.bucket, a2.object_key FROM message_attachments a2
        JOIN messages m2 ON m2.id = a2.message_id AND m2.deleted_at IS NULL
        GROUP BY a2.bucket, a2.object_key HAVING count(*) > 1
        ORDER BY a2.bucket, a2.object_key LIMIT ${limit}
      ) dup CROSS JOIN LATERAL (
        SELECT a.id, a.bucket, a.object_key AS "objectKey", a.message_id AS "messageId",
          m.conversation_id AS "conversationId", m.sender_id AS "senderId",
          a.size_bytes::text AS "sizeBytes"
        FROM message_attachments a JOIN messages m ON m.id = a.message_id
        WHERE a.bucket = dup.bucket AND a.object_key = dup.object_key AND m.deleted_at IS NULL
        ORDER BY a.id DESC LIMIT 1
      ) candidate
      ORDER BY candidate.bucket, candidate."objectKey"
    `);
    return result.rows.map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }));
  }

  async replaceSharedAttachmentKey(
    id: string,
    bucket: string,
    sourceKey: string,
    destinationKey: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [candidate] = await tx
        .select({ status: messageCleanupJobs.status, purpose: messageCleanupJobs.purpose })
        .from(messageCleanupJobs)
        .where(
          and(
            eq(messageCleanupJobs.bucket, bucket),
            eq(messageCleanupJobs.objectKey, destinationKey),
          ),
        )
        .for("update")
        .limit(1);
      if (!candidate || candidate.status === "PROCESSING" || candidate.purpose !== "ORPHAN")
        throw new BusinessError("CONFLICT");
      const updated = await tx.execute<{ id: string }>(sql`
        UPDATE message_attachments a SET object_key = ${destinationKey}
        WHERE a.id = ${id}::uuid AND a.bucket = ${bucket} AND a.object_key = ${sourceKey}
          AND EXISTS (SELECT 1 FROM messages m WHERE m.id = a.message_id AND m.deleted_at IS NULL)
        RETURNING a.id
      `);
      if (updated.rows.length === 0) return false;
      await tx
        .update(messageCleanupJobs)
        .set({ status: "COMPLETE", leaseUntil: null, updatedAt: sql`now()` })
        .where(
          and(
            eq(messageCleanupJobs.bucket, bucket),
            eq(messageCleanupJobs.objectKey, destinationKey),
          ),
        );
      return true;
    });
  }

  async backfillLegacyRevocations(limit: number): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: messages.id,
          conversationId: messages.conversationId,
          senderId: messages.senderId,
          kind: messages.kind,
          clientMsgId: messages.clientMsgId,
          deletedAt: messages.deletedAt,
        })
        .from(messages)
        .where(sql`${messages.deletedAt} IS NOT NULL AND ${messages.kind}::text <> 'CALL'`)
        .orderBy(asc(messages.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => row.id);
      const attachments = await tx
        .select({
          messageId: messageAttachments.messageId,
          kind: messageAttachments.kind,
          bucket: messageAttachments.bucket,
          objectKey: messageAttachments.objectKey,
        })
        .from(messageAttachments)
        .where(inArray(messageAttachments.messageId, ids));
      const byMessage = new Map<string, typeof attachments>();
      for (const attachment of attachments) {
        const list = byMessage.get(attachment.messageId) ?? [];
        list.push(attachment);
        byMessage.set(attachment.messageId, list);
      }
      await tx
        .insert(messageTombstones)
        .values(
          rows.map((row) => ({
            id: row.id,
            conversationId: row.conversationId,
            senderId: row.senderId,
            kind: row.kind,
            clientMsgId: row.clientMsgId,
            contentCategory: revokedCategory(row.kind, byMessage.get(row.id) ?? []),
            createdAt: sql`(SELECT created_at FROM messages WHERE id = ${row.id}::uuid)`,
            deletedAt: row.deletedAt!,
          })),
        )
        .onConflictDoNothing();
      if (attachments.length > 0) {
        const graceSecs =
          Number(get_env("S3_PRESIGN_TTL_SECS", String(S3_PRESIGN_TTL_SECS))) +
          MESSAGE_CLEANUP_SAFETY_SECS;
        const notBefore = new Date(Date.now() + graceSecs * 1000);
        await tx
          .insert(messageCleanupJobs)
          .values([
            ...new Map(
              attachments.map((att) => [
                `${att.bucket}\0${att.objectKey}`,
                {
                  bucket: att.bucket,
                  objectKey: att.objectKey,
                  purpose: "REVOKE" as const,
                  notBefore,
                },
              ]),
            ).values(),
          ])
          .onConflictDoUpdate({
            target: [messageCleanupJobs.bucket, messageCleanupJobs.objectKey],
            set: {
              purpose: "REVOKE",
              status: "PENDING",
              attempts: 0,
              leaseUntil: null,
              notBefore,
              updatedAt: sql`now()`,
            },
          });
      }
      await tx.delete(messages).where(inArray(messages.id, ids));
      return rows.length;
    });
  }

  private async hardRevoke(messageId: string, senderId: string): Promise<Message | null> {
    return this.db.transaction(async (tx) => {
      const [initial] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, messageId))
        .limit(1);
      if (!initial) {
        const [prior] = await tx
          .select(revokedColumns)
          .from(messageTombstones)
          .where(and(eq(messageTombstones.id, messageId), eq(messageTombstones.senderId, senderId)))
          .limit(1);
        return prior ? revokedMessage(prior) : null;
      }

      const [conversation] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, initial.conversationId), isNull(conversations.deletedAt)))
        .for("update")
        .limit(1);
      if (!conversation) return null;
      const [participant] = await tx
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, initial.conversationId),
            eq(conversationParticipants.userId, senderId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share")
        .limit(1);
      if (!participant) return null;

      const [message] = await tx
        .select({
          id: messages.id,
          conversationId: messages.conversationId,
          senderId: messages.senderId,
          kind: messages.kind,
          clientMsgId: messages.clientMsgId,
          deletedAt: messages.deletedAt,
        })
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.conversationId, initial.conversationId),
            eq(messages.senderId, senderId),
            ne(messages.kind, "CALL"),
          ),
        )
        .for("update")
        .limit(1);
      if (!message) {
        const [prior] = await tx
          .select(revokedColumns)
          .from(messageTombstones)
          .where(and(eq(messageTombstones.id, messageId), eq(messageTombstones.senderId, senderId)))
          .limit(1);
        return prior ? revokedMessage(prior) : null;
      }
      const [visible] = await tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(
          conversationParticipants,
          and(
            eq(conversationParticipants.conversationId, messages.conversationId),
            eq(conversationParticipants.userId, senderId),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .where(
          and(
            eq(messages.id, messageId),
            messageVisibleToParticipant(
              eq(messages.conversationId, conversationParticipants.conversationId),
            ),
          ),
        )
        .limit(1);
      if (!visible) return null;
      const attachments = await tx
        .select({
          bucket: messageAttachments.bucket,
          objectKey: messageAttachments.objectKey,
          kind: messageAttachments.kind,
        })
        .from(messageAttachments)
        .where(eq(messageAttachments.messageId, messageId));
      const revokedAt = message.deletedAt ?? new Date();
      const [tombstone] = await tx
        .insert(messageTombstones)
        .values({
          id: message.id,
          conversationId: message.conversationId,
          senderId: message.senderId,
          kind: message.kind,
          clientMsgId: message.clientMsgId,
          contentCategory: revokedCategory(message.kind, attachments),
          createdAt: sql`(SELECT created_at FROM messages WHERE id = ${message.id}::uuid)`,
          deletedAt: revokedAt,
        })
        .onConflictDoNothing()
        .returning(revokedColumns);
      if (!tombstone) throw new BusinessError("CONFLICT");

      if (attachments.length > 0) {
        const graceSecs =
          Number(get_env("S3_PRESIGN_TTL_SECS", String(S3_PRESIGN_TTL_SECS))) +
          MESSAGE_CLEANUP_SAFETY_SECS;
        const notBefore = new Date(Date.now() + graceSecs * 1000);
        await tx
          .insert(messageCleanupJobs)
          .values([
            ...new Map(
              attachments.map(({ bucket, objectKey }) => [
                `${bucket}\0${objectKey}`,
                { bucket, objectKey, notBefore, purpose: "REVOKE" as const },
              ]),
            ).values(),
          ])
          .onConflictDoUpdate({
            target: [messageCleanupJobs.bucket, messageCleanupJobs.objectKey],
            set: {
              purpose: "REVOKE",
              status: "PENDING",
              attempts: 0,
              leaseUntil: null,
              notBefore,
              updatedAt: sql`now()`,
            },
          });
      }
      await tx.delete(messages).where(eq(messages.id, message.id));
      await tx
        .update(conversations)
        .set({
          unreadRevision: sql`${conversations.unreadRevision} + 1`,
          lastMessagePreview: sql`CASE WHEN ${conversations.lastMessageId} = ${messageId}::uuid THEN ${MESSAGE_REVOKED_PREVIEW_TOKEN} ELSE ${conversations.lastMessagePreview} END`,
          updatedAt: sql`CASE WHEN ${conversations.lastMessageId} = ${messageId}::uuid THEN now() ELSE ${conversations.updatedAt} END`,
        })
        .where(eq(conversations.id, message.conversationId));
      await appendTimelineChanges(tx, message.conversationId, [
        { id: message.id, kind: "updated" },
      ]);
      return revokedMessage(tombstone);
    });
  }

  async reactMessage(
    userId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessageReactionResult> {
    return this.db.transaction(async (tx) => {
      const target = await this.lockReactionTarget(tx, userId, messageId);

      const [existing] = await tx
        .select({ emoji: messageReactions.emoji })
        .from(messageReactions)
        .where(and(eq(messageReactions.messageId, messageId), eq(messageReactions.userId, userId)))
        .limit(1);

      if (existing && existing.emoji === emoji) {
        await tx
          .delete(messageReactions)
          .where(
            and(eq(messageReactions.messageId, messageId), eq(messageReactions.userId, userId)),
          );
      } else {
        await tx
          .insert(messageReactions)
          .values({ messageId, userId, emoji })
          .onConflictDoUpdate({
            target: [messageReactions.messageId, messageReactions.userId],
            set: { emoji, createdAt: sql`now()` },
          });
      }

      const allReactions = await tx
        .select({ emoji: messageReactions.emoji, userId: messageReactions.userId })
        .from(messageReactions)
        .where(eq(messageReactions.messageId, messageId));

      await appendTimelineChanges(tx, target.conversationId, [{ id: messageId, kind: "updated" }]);
      return {
        ...target,
        reactions: groupReactions(allReactions) ?? [],
      };
    });
  }

  private async lockReactionTarget(
    tx: DbTx,
    userId: string,
    messageId: string,
  ): Promise<Omit<MessageReactionResult, "reactions">> {
    const [target] = await tx
      .select({ conversationId: messages.conversationId, deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.id, messageId))
      .limit(1);
    if (!target || target.deletedAt) throw new BusinessError("MESSAGE_NOT_FOUND");
    const { conversationId } = target;

    // Match hide/revoke and group membership lock order. Check visibility in a
    // later statement so it sees any hide that committed while waiting here.
    const [conversation] = await tx
      .select({ kind: conversations.kind })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .for("share")
      .limit(1);
    if (!conversation) throw new BusinessError("NOT_PARTICIPANT");

    const ownActiveMembership = and(
      eq(conversationParticipants.conversationId, conversationId),
      eq(conversationParticipants.userId, userId),
      isNull(conversationParticipants.leftAt),
    );
    const [participant] = await tx
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(ownActiveMembership)
      .for("share")
      .limit(1);
    if (!participant) throw new BusinessError("NOT_PARTICIPANT");

    const directPartnerId =
      conversation.kind === "DIRECT"
        ? await this.lockDirectReactionFriendship(tx, conversationId, userId)
        : undefined;
    const [msg] = await tx
      .select({ kind: messages.kind })
      .from(messages)
      .innerJoin(conversationParticipants, ownActiveMembership)
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.conversationId, conversationId),
          isNull(messages.deletedAt),
          messageNotHiddenForViewer(sql`${messages.id}`, userId),
          messageVisibleToParticipant(eq(messages.conversationId, conversationId)),
        ),
      )
      .for("update", { of: messages })
      .limit(1);
    if (!msg) throw new BusinessError("MESSAGE_NOT_FOUND");
    return { conversationId, messageKind: msg.kind, directPartnerId };
  }

  private async lockDirectReactionFriendship(
    tx: DbTx,
    conversationId: string,
    userId: string,
  ): Promise<string | undefined> {
    const [partner] = await tx
      .select({ id: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          ne(conversationParticipants.userId, userId),
          isNull(conversationParticipants.leftAt),
        ),
      )
      .limit(1);
    if (!partner) return;

    const [userLow, userHigh] = [userId, partner.id].sort();
    const [relation] = await tx
      .select({ status: friendships.status })
      .from(friendships)
      .where(and(eq(friendships.userLow, userLow), eq(friendships.userHigh, userHigh)))
      .for("share")
      .limit(1);
    if (relation?.status === "BLOCKED") throw new BusinessError("USER_BLOCKED");
    if (relation?.status !== "ACCEPTED") throw new BusinessError("FRIENDSHIP_REQUIRED");
    return partner.id;
  }
}
