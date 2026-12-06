import { sql, type SQL } from "drizzle-orm";
import { messageHiddenForUsers, messages } from "../message/schema.js";
import { conversationParticipants } from "./schema.js";

/**
 * The single history-boundary rule for "can this viewer see this message?".
 * Used by access checks, recipient fan-out and unread counts so those endpoints
 * cannot disagree about what is visible after a user joins or leaves a group.
 *
 * `conversationFilter` pins the subquery to either the joined participant row
 * (unread counts) or an explicit conversation id (recipient lookups).
 */
export function messageVisibleToParticipant(
  conversationFilter: SQL,
  row: { createdAt: SQL; id: SQL } = {
    createdAt: sql`${messages.createdAt}`,
    id: sql`${messages.id}`,
  },
  boundary: {
    messageId: SQL;
    createdAt: SQL;
    wasEmpty: SQL;
    joinedAt: SQL;
  } = {
    messageId: sql`${conversationParticipants.historyBoundaryMessageId}`,
    createdAt: sql`${conversationParticipants.historyBoundaryCreatedAt}`,
    wasEmpty: sql`${conversationParticipants.historyBoundaryWasEmpty}`,
    joinedAt: sql`${conversationParticipants.joinedAt}`,
  },
): SQL {
  return sql`(
    (${boundary.messageId} IS NOT NULL
      AND ${boundary.createdAt} IS NOT NULL
      AND ${conversationFilter}
      AND ROW(${row.createdAt}, ${row.id}) > ROW(${boundary.createdAt}, ${boundary.messageId}))
    OR (${boundary.messageId} IS NULL AND ${boundary.wasEmpty} = true)
    OR (${boundary.messageId} IS NULL AND ${boundary.wasEmpty} = false AND ${row.createdAt} > ${boundary.joinedAt})
  )`;
}

export function messageNotHiddenForViewer(messageId: SQL, viewerId: string | SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${messageHiddenForUsers}
    WHERE ${messageHiddenForUsers.messageId} = ${messageId}
      AND ${messageHiddenForUsers.userId} = ${viewerId}
  )`;
}
