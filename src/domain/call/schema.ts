import { CALL_MEDIA, CALL_STATUS } from "./constants.js";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidV7 } from "../../utils/database.js";
import { conversations } from "../conversation/schema.js";
import { users } from "../user/schema.js";

export const callMediaEnum = pgEnum("call_media", [CALL_MEDIA.VOICE, CALL_MEDIA.VIDEO]);
export const callKindEnum = pgEnum("call_kind", ["DIRECT", "GROUP"]);

export const callStatusEnum = pgEnum("call_status", [
  CALL_STATUS.INITIATED,
  CALL_STATUS.RINGING,
  CALL_STATUS.ACCEPTED,
  CALL_STATUS.REJECTED,
  CALL_STATUS.MISSED,
  CALL_STATUS.CANCELLED,
  CALL_STATUS.COMPLETED,
  CALL_STATUS.FAILED,
  "GROUP_INIT",
  "GROUP_ACTIVE",
]);

export const callParticipantStateEnum = pgEnum("call_participant_state", [
  "INVITED",
  "ACCEPTED",
  "JOINED",
  "DECLINED",
  "MISSED",
  "RECONNECTING",
  "LEFT",
]);

export const calls = pgTable(
  "calls",
  {
    id: uuidV7("id").primaryKey(),
    kind: callKindEnum("kind").notNull().default("DIRECT"),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    callerId: uuid("caller_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    calleeId: uuid("callee_id").references(() => users.id, { onDelete: "cascade" }),
    media: callMediaEnum("media").notNull(),
    status: callStatusEnum("status").notNull().default(CALL_STATUS.INITIATED),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    endReason: text("end_reason"),
    ownerInstanceId: uuid("owner_instance_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    durationSecs: integer("duration_secs").generatedAlwaysAs(
      sql`CASE WHEN answered_at IS NULL OR ended_at IS NULL THEN 0 ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (ended_at - answered_at))))::INT END`,
    ),
  },
  (table) => [
    check("calls_no_self_chk", sql`${table.callerId} <> ${table.calleeId}`),
    check(
      "calls_kind_callee_chk",
      sql`(${table.kind} = 'DIRECT' AND ${table.calleeId} IS NOT NULL)
        OR (${table.kind} = 'GROUP' AND ${table.calleeId} IS NULL)`,
    ),
    // Compare status as text so the generated migration can add enum values and
    // this constraint in one transaction without using uncommitted enum values.
    check(
      "calls_kind_status_chk",
      sql`(${table.kind} = 'DIRECT' AND ${table.status}::text IN
        ('INITIATED', 'RINGING', 'ACCEPTED', 'REJECTED', 'MISSED', 'CANCELLED', 'COMPLETED', 'FAILED'))
        OR (${table.kind} = 'GROUP' AND ${table.status}::text IN
        ('GROUP_INIT', 'GROUP_ACTIVE', 'COMPLETED'))`,
    ),
    // The status constraint makes every non-COMPLETED group call an open call.
    // This predicate uses an existing enum value and remains immutable for PostgreSQL.
    uniqueIndex("calls_group_open_uq")
      .on(table.conversationId)
      .where(sql`${table.kind} = 'GROUP' AND ${table.status} <> 'COMPLETED'`),
    index("calls_conv_idx").on(table.conversationId, table.startedAt.desc()),
    index("calls_caller_idx").on(table.callerId, table.status, table.startedAt.desc()),
    index("calls_callee_idx").on(table.calleeId, table.status, table.startedAt.desc()),
  ],
);

export type Call = typeof calls.$inferSelect;
export type NewCall = typeof calls.$inferInsert;

export const callCleanupOperationEnum = pgEnum("call_cleanup_operation", [
  "RELEASE_LOCK",
  "REMOVE_PARTICIPANT",
  "DELETE_ROOM",
]);

/** Keep cleanup targets even if a call/user is deleted; these IDs deliberately have no cascade FK. */
export const callCleanupJobs = pgTable(
  "call_cleanup_jobs",
  {
    id: uuidV7("id").primaryKey(),
    callKind: callKindEnum("call_kind").notNull(),
    callId: uuid("call_id").notNull(),
    userId: uuid("user_id"),
    joinAttemptId: uuid("join_attempt_id"),
    operation: callCleanupOperationEnum("operation").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    unique("call_cleanup_target_uq")
      .on(table.callKind, table.callId, table.operation, table.userId, table.joinAttemptId)
      .nullsNotDistinct(),
    index("call_cleanup_pending_idx").on(table.callKind, table.nextAttemptAt),
    check(
      "call_cleanup_target_chk",
      sql`(${table.operation} = 'DELETE_ROOM' AND ${table.userId} IS NULL AND ${table.joinAttemptId} IS NULL)
        OR (${table.operation} IN ('RELEASE_LOCK', 'REMOVE_PARTICIPANT') AND ${table.userId} IS NOT NULL
          AND (${table.callKind} = 'DIRECT' OR ${table.joinAttemptId} IS NOT NULL))`,
    ),
  ],
);

export type CallCleanupJob = typeof callCleanupJobs.$inferSelect;
export type NewCallCleanupJob = typeof callCleanupJobs.$inferInsert;

/** Invitation snapshot and media attempts for group calls only; direct calls never write here. */
export const callParticipants = pgTable(
  "call_participants",
  {
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: callParticipantStateEnum("state").notNull().default("INVITED"),
    isHost: boolean("is_host").notNull().default(false),
    invitedAt: timestamp("invited_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "date" }),
    leftAt: timestamp("left_at", { withTimezone: true, mode: "date" }),
    joinAttemptId: uuid("join_attempt_id"),
    reconnectExpiresAt: timestamp("reconnect_expires_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    primaryKey({ columns: [table.callId, table.userId] }),
    index("call_participants_user_call_idx").on(table.userId, table.callId),
    index("call_participants_call_state_idx").on(table.callId, table.state),
    uniqueIndex("call_participants_join_attempt_uq")
      .on(table.joinAttemptId)
      .where(sql`${table.joinAttemptId} IS NOT NULL`),
    uniqueIndex("call_one_host")
      .on(table.callId)
      .where(sql`${table.isHost} = true`),
  ],
);

// CallParticipant already names a user profile in types.ts.
export type GroupCallParticipant = typeof callParticipants.$inferSelect;
export type NewGroupCallParticipant = typeof callParticipants.$inferInsert;

/** Hiding a call from history is private to one participant; the call itself remains intact. */
export const callHistoryHiddenForUsers = pgTable(
  "call_history_hidden_for_users",
  {
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    hiddenAt: timestamp("hidden_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.callId, table.userId] }),
    index("call_history_hidden_user_idx").on(table.userId),
  ],
);
