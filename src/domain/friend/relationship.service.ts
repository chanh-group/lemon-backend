import { DirectCallCleanupService } from "../call/direct-cleanup.js";
import { CALL_END_REASON } from "../call/constants.js";
import { Inject, Injectable } from "@nestjs/common";
import { CACHE_STORE, type CacheStoreExt } from "../../utils/cache/store.js";
import { noteFeedKey, storyFeedKey, typingKey } from "../../utils/cache/keys.js";
import { RealtimeService } from "../realtime/service.js";
import { RelationshipPgRepository } from "./relationship.pg.js";

@Injectable()
export class RelationshipService {
  constructor(
    private readonly repo: RelationshipPgRepository,
    private readonly realtime: RealtimeService,
    private readonly cleanup: DirectCallCleanupService,
    @Inject(CACHE_STORE) private readonly cache: CacheStoreExt,
  ) {}

  async block(actorId: string, peerId: string) {
    const result = await this.repo.block(actorId, peerId);
    if (result.directConversationId) {
      const conversationId = result.directConversationId;
      await this.cache.deleteManyBestEffort(
        [actorId, peerId].map((id) => typingKey(conversationId, id)),
      );
      this.realtime.clearDirectTyping(conversationId, actorId, peerId);
    }
    if (result.changed || result.removedFriendship) {
      await this.cache.invalidateFeedsBestEffort(
        [actorId, peerId].flatMap((id) => [storyFeedKey(id), noteFeedKey(id)]),
      );
      if (result.removedFriendship) this.realtime.emitFriendRemoved(actorId, peerId);
      this.realtime.emitRelationshipUpdated(actorId, peerId);
    }
    for (const call of result.terminatedCalls) {
      this.realtime.emitCallEnded(call.id, call.callerId, call.calleeId!, {
        callId: call.id,
        reason: CALL_END_REASON.CONTACT_UNAVAILABLE,
        durationSecs: call.durationSecs ?? 0,
      });
      this.realtime.emitCallHistoryUpdated(call.id, call.callerId, call.calleeId!);
      this.realtime.emitCallTimelineUpdated(
        call.conversationId,
        call.id,
        call.callerId,
        call.calleeId!,
      );
      this.realtime.leaveCall([call.callerId, call.calleeId!], call.id);
    }
    if (result.terminatedCalls.length > 0) await this.cleanup.drain();
    return result.relationship;
  }

  async unblock(actorId: string, peerId: string, expectedBlockId: string) {
    const result = await this.repo.unblock(actorId, peerId, expectedBlockId);
    if (result.changed) {
      await this.cache.invalidateFeedsBestEffort(
        [actorId, peerId].flatMap((id) => [storyFeedKey(id), noteFeedKey(id)]),
      );
      this.realtime.emitRelationshipUpdated(actorId, peerId);
    }
    return result.relationship;
  }
}
