import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { created, uuidV7 } from "../../utils/database.js";
import { conversations } from "../conversation/schema.js";
import { calls } from "../call/schema.js";
import type { StoryPreview } from "../story/types.js";
import { stories } from "../story/schema.js";
import { users } from "../user/schema.js";
import { MESSAGE_MAX_BODY_LENGTH } from "./constants.js";

export const messageKindEnum = pgEnum("message_kind", [
  "TEXT",
  "IMAGE",
  "VIDEO",
  "AUDIO",
  "FILE",
  "SYSTEM",
  "STORY_REPLY",
  "STORY_REACTION",
  "CALL",
]);
export type MessageKind = (typeof messageKindEnum.enumValues)[number];

export const messageSyncHeads = pgTable("message_sync_heads", {
  conversationId: uuid("conversation_id")
    .primaryKey()
    .references(() => conversations.id, { onDelete: "cascade" }),
  revision: bigint("revision", { mode: "bigint" }).notNull(),
});

export const messageSyncChanges = pgTable(
  "message_sync_changes",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => messageSyncHeads.conversationId, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    messageId: uuid("message_id").notNull(),
    viewerId: uuid("viewer_id"),
    kind: text("kind", { enum: ["created", "updated", "hidden"] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.revision] }),
    check(
      "message_sync_change_kind_chk",
      sql`
      (${table.kind} IN ('created', 'updated') AND ${table.viewerId} IS NULL)
      OR (${table.kind} = 'hidden' AND ${table.viewerId} IS NOT NULL)`,
    ),
  ],
);

export const attachmentKindEnum = pgEnum("attachment_kind", ["IMAGE", "VIDEO", "AUDIO", "FILE"]);
export const revokedContentCategoryEnum = pgEnum("revoked_content_category", [
  "MESSAGE",
  "ATTACHMENT",
  "VOICE",
  "STORY",
  "UNKNOWN",
]);
export const messageCleanupStatusEnum = pgEnum("message_cleanup_status", [
  "PENDING",
  "PROCESSING",
  "FAILED",
  "COMPLETE",
]);
export const messageCleanupPurposeEnum = pgEnum("message_cleanup_purpose", ["ORPHAN", "REVOKE"]);

export const messages = pgTable(
  "messages",
  {
    id: uuidV7("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: messageKindEnum("kind").notNull().default("TEXT"),
    body: text("body"),
    replyToId: uuid("reply_to_id"),
    storyId: uuid("story_id").references(() => stories.id, {
      onDelete: "set null",
    }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "cascade" }),
    storyPreview: jsonb("story_preview").$type<StoryPreview>(),
    clientMsgId: text("client_msg_id"),
    isForwarded: boolean("is_forwarded").notNull().default(false),
    editedAt: timestamp("edited_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    createdAt: created("created_at"),
  },
  (table) => [
    check(
      "messages_content_chk",
      sql`${table.body} IS NOT NULL OR ${table.kind}::text IN ('IMAGE', 'VIDEO', 'AUDIO', 'FILE', 'CALL')`,
    ),
    check(
      "messages_call_ref_chk",
      sql`(${table.kind}::text = 'CALL') = (${table.callId} IS NOT NULL)`,
    ),
    check("messages_call_body_chk", sql`${table.kind}::text <> 'CALL' OR ${table.body} IS NULL`),
    check(
      "messages_body_len_chk",
      sql`${table.body} IS NULL OR char_length(${table.body}) <= ${sql.raw(String(MESSAGE_MAX_BODY_LENGTH))}`,
    ),
    uniqueIndex("messages_client_msg_uq")
      .on(table.conversationId, table.senderId, table.clientMsgId)
      .where(sql`${table.clientMsgId} IS NOT NULL`),
    uniqueIndex("messages_call_id_uq")
      .on(table.callId)
      .where(sql`${table.callId} IS NOT NULL`),
    index("messages_timeline_idx").on(
      table.conversationId,
      table.createdAt.desc().nullsLast(),
      table.id.desc().nullsLast(),
    ),
    index("messages_sender_idx").on(table.senderId, table.id.desc()),
    index("messages_reply_idx").on(table.replyToId),
    index("messages_story_idx").on(table.storyId),
  ],
);

/** Permanent metadata only; no body, attachment key, or story preview. */
export const messageTombstones = pgTable(
  "message_tombstones",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: messageKindEnum("kind").notNull(),
    // Preserve send idempotency after the content row is physically deleted.
    clientMsgId: text("client_msg_id"),
    contentCategory: revokedContentCategoryEnum("content_category").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    uniqueIndex("message_tombstones_client_msg_uq")
      .on(table.conversationId, table.senderId, table.clientMsgId)
      .where(sql`${table.clientMsgId} IS NOT NULL`),
    index("message_tombstones_timeline_idx").on(
      table.conversationId,
      table.createdAt.desc().nullsLast(),
      table.id.desc().nullsLast(),
    ),
  ],
);

export const messageCleanupJobs = pgTable(
  "message_cleanup_jobs",
  {
    id: uuidV7("id").primaryKey(),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    purpose: messageCleanupPurposeEnum("purpose").notNull().default("ORPHAN"),
    status: messageCleanupStatusEnum("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    notBefore: timestamp("not_before", { withTimezone: true, mode: "date" }).notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    createdAt: created("created_at"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("message_cleanup_object_uq").on(table.bucket, table.objectKey),
    index("message_cleanup_pending_idx").on(table.status, table.notBefore),
  ],
);

export const messageHiddenForUsers = pgTable(
  "message_hidden_for_users",
  {
    messageId: uuid("message_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    hiddenAt: created("hidden_at"),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.userId] }),
    index("message_hidden_user_idx").on(table.userId),
  ],
);

export const messageAttachments = pgTable(
  "message_attachments",
  {
    id: uuidV7("id").primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    kind: attachmentKindEnum("kind").notNull(),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    checksum: text("checksum"),
    createdAt: created("created_at"),
  },
  (table) => [index("message_attachments_msg_idx").on(table.messageId)],
);

export const messageReactions = pgTable(
  "message_reactions",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: created("created_at"),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.userId] }),
    index("message_reactions_msg_idx").on(table.messageId),
    index("message_reactions_user_idx").on(table.userId),
  ],
);

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type MessageAttachment = typeof messageAttachments.$inferSelect;
export type NewMessageAttachment = typeof messageAttachments.$inferInsert;
export type MessageReaction = typeof messageReactions.$inferSelect;
export type MessageTombstone = typeof messageTombstones.$inferSelect;
export type MessageCleanupJob = typeof messageCleanupJobs.$inferSelect;
export type NewMessageReaction = typeof messageReactions.$inferInsert;
