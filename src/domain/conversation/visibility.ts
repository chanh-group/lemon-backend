import { sql, type SQL } from "drizzle-orm";
import { messages } from "../message/schema.js";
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
): SQL {
  return sql`(
    (${conversationParticipants.historyBoundaryMessageId} IS NOT NULL
      AND ${conversationParticipants.historyBoundaryCreatedAt} IS NOT NULL
      AND ${conversationFilter}
      AND ROW(date_trunc('milliseconds', ${row.createdAt}), ${row.id}) > ROW(date_trunc('milliseconds', ${conversationParticipants.historyBoundaryCreatedAt}), ${conversationParticipants.historyBoundaryMessageId}))
    OR (${conversationParticipants.historyBoundaryMessageId} IS NULL AND ${conversationParticipants.historyBoundaryWasEmpty} = true)
    OR (${conversationParticipants.historyBoundaryMessageId} IS NULL AND ${conversationParticipants.historyBoundaryWasEmpty} = false AND ${row.createdAt} > ${conversationParticipants.joinedAt})
  )`;
}
