import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { BusinessError } from "../../utils/errors/business.js";
import { assertContactInTransaction, lockContactPair } from "../friend/policy.pg.js";
import { ACTIVE_CALL_STATUSES } from "./constants.js";
import { conversations, conversationParticipants } from "../conversation/schema.js";
import { lockConversationForWrite } from "../message/write-locks.pg.js";
import { calls } from "./schema.js";

@Injectable()
export class DirectCallAccessPgRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  /** The callback may only sign locally; never put a network side effect under DB locks. */
  async authorizeToken<T>(userId: string, callId: string, sign: () => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          callerId: calls.callerId,
          calleeId: calls.calleeId,
          conversationId: calls.conversationId,
        })
        .from(calls)
        .where(and(eq(calls.id, callId), eq(calls.kind, "DIRECT")))
        .limit(1);
      if (!target?.calleeId) throw new BusinessError("CALL_NOT_FOUND");
      if (userId !== target.callerId && userId !== target.calleeId)
        throw new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT");
      await lockContactPair(tx, target.callerId, target.calleeId);
      await assertContactInTransaction(tx, target.callerId, target.calleeId);
      const conversation = await lockConversationForWrite(
        tx,
        target.conversationId,
        { id: conversations.id },
        { mode: "share", activeOnly: true },
      );
      if (!conversation) throw new BusinessError("NOT_PARTICIPANT");
      const members = await tx
        .select({ id: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(
          and(
            eq(conversationParticipants.conversationId, target.conversationId),
            inArray(conversationParticipants.userId, [target.callerId, target.calleeId]),
            isNull(conversationParticipants.leftAt),
          ),
        )
        .for("share");
      if (members.length !== 2) throw new BusinessError("NOT_PARTICIPANT");
      const [active] = await tx
        .select({ id: calls.id })
        .from(calls)
        .where(and(eq(calls.id, callId), inArray(calls.status, ACTIVE_CALL_STATUSES)))
        .for("share")
        .limit(1);
      if (!active) throw new BusinessError("CALL_INVALID_STATE");
      return sign();
    });
  }
}
