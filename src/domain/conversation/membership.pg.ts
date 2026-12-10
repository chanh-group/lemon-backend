import { and, eq, isNull } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { conversationParticipants } from "./schema.js";
export async function getGroupMembership(db: DrizzleDb, conversationId: string, userId: string) {
  const [row] = await db
    .select({
      role: conversationParticipants.role,
      historyBoundaryMessageId: conversationParticipants.historyBoundaryMessageId,
    })
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId),
        isNull(conversationParticipants.leftAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function isParticipant(
  db: DrizzleDb,
  conversationId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ conversationId: conversationParticipants.conversationId })
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId),
        isNull(conversationParticipants.leftAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function getParticipantUserIds(
  db: DrizzleDb,
  conversationId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        isNull(conversationParticipants.leftAt),
      ),
    );
  return rows.map((r) => r.userId);
}

export async function getActiveConversationIds(db: DrizzleDb, userId: string): Promise<string[]> {
  const rows = await db
    .select({ conversationId: conversationParticipants.conversationId })
    .from(conversationParticipants)
    .where(
      and(eq(conversationParticipants.userId, userId), isNull(conversationParticipants.leftAt)),
    );
  return rows.map((row) => row.conversationId);
}
