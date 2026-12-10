import { and, eq, isNull } from "drizzle-orm";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";
import type { SelectedFields } from "drizzle-orm/pg-core";
import type { DrizzleDb } from "../../configs/database.js";
import { conversations, conversationParticipants } from "../conversation/schema.js";

export type DbTx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

/** Call this before locking membership, targets or sync heads on the same transaction. */
export async function lockConversationForWrite<T extends SelectedFields>(
  tx: DbTx,
  conversationId: string,
  columns: T,
  options: { mode: "update" | "share"; activeOnly?: boolean },
) {
  const [row] = await tx
    .select(columns as SelectedFields)
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        options.activeOnly ? isNull(conversations.deletedAt) : undefined,
      ),
    )
    .for(options.mode)
    .limit(1);
  return row as SelectResultFields<T> | undefined;
}

/** The caller must already hold the conversation lock; keep its projection explicit. */
export async function lockParticipantForWrite<T extends SelectedFields>(
  tx: DbTx,
  conversationId: string,
  userId: string,
  columns: T,
  options: { activeOnly: boolean } = { activeOnly: true },
) {
  const [row] = await tx
    .select(columns as SelectedFields)
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId),
        options.activeOnly ? isNull(conversationParticipants.leftAt) : undefined,
      ),
    )
    .for("share")
    .limit(1);
  return row as SelectResultFields<T> | undefined;
}
