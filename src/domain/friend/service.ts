import { RelationshipPgRepository } from "./relationship.pg.js";
import { Inject, Injectable } from "@nestjs/common";
import { CACHE_STORE, type CacheStoreExt } from "../../utils/cache/store.js";
import { noteFeedKey, storyFeedKey } from "../../utils/cache/keys.js";
import { BusinessError } from "../../utils/errors/business.js";
import { USER_REPOSITORY, type UserRepository } from "../user/repository.js";
import { RealtimeService } from "../realtime/service.js";
import { FRIEND_REPOSITORY, type FriendRepository } from "./repository.js";
import { assertContact } from "./policy.js";
import type { ConversationResponse } from "../conversation/dto/response.js";

@Injectable()
export class FriendService {
  constructor(
    @Inject(FRIEND_REPOSITORY) private readonly friendRepo: FriendRepository,
    @Inject(USER_REPOSITORY) private readonly userRepo: UserRepository,
    private readonly realtimeService: RealtimeService,
    @Inject(CACHE_STORE) private readonly cache: CacheStoreExt,
    private readonly relationships: RelationshipPgRepository,
  ) {}

  async sendRequest(requesterId: string, addresseeId: string): Promise<void> {
    if (!addresseeId || requesterId === addresseeId) {
      throw new BusinessError(
        requesterId === addresseeId ? "CANNOT_CHAT_WITH_SELF" : "BAD_REQUEST",
      );
    }
    const [addressee, requester] = await Promise.all([
      this.userRepo.findIdentityById(addresseeId),
      this.userRepo.findSummaryById(requesterId),
    ]);
    if (!addressee) {
      throw new BusinessError("USER_NOT_FOUND");
    }
    if (!requester) throw new BusinessError("USER_NOT_FOUND");

    const result = await this.friendRepo.createRequest(requesterId, addresseeId);
    const request = result.friendship;
    if (request.status === "BLOCKED") throw new BusinessError("CONTACT_UNAVAILABLE");
    if (request.status === "ACCEPTED") throw new BusinessError("ALREADY_FRIENDS");
    if (!result.created || request.requesterId !== requesterId) {
      throw new BusinessError("FRIEND_REQUEST_EXISTS");
    }

    this.realtimeService.emitRelationshipUpdated(requesterId, addresseeId);
    this.realtimeService.emitFriendRequestReceived(addresseeId, {
      id: request.id,
      user: {
        id: requesterId,
        name: requester.fullName,
        username: requester.username,
      },
    });
  }

  async listRequestsPage(
    userId: string,
    incomingCursor: string | undefined,
    outgoingCursor: string | undefined,
    limit: number,
  ) {
    const page = await this.friendRepo.listRequestsPage(
      userId,
      incomingCursor,
      outgoingCursor,
      limit,
    );
    const enriched = await this.relationships.enrich(
      userId,
      [...page.incoming.items, ...page.outgoing.items],
      (row) => row.user.id,
    );
    return {
      incoming: { ...page.incoming, items: enriched.slice(0, page.incoming.items.length) },
      outgoing: { ...page.outgoing, items: enriched.slice(page.incoming.items.length) },
    };
  }

  async listFriendsPage(userId: string, cursor: string | undefined, limit: number) {
    const page = await this.friendRepo.listFriendsPage(userId, cursor, limit);
    return { ...page, items: await this.relationships.enrich(userId, page.items, (row) => row.id) };
  }

  findAcceptedFriendIds(userId: string, candidates: string[]) {
    return this.friendRepo.findAcceptedFriendIds(userId, candidates);
  }

  async acceptRequest(requestId: string, userId: string): Promise<ConversationResponse> {
    const accepted = await this.friendRepo.acceptRequest(requestId, userId);
    if (!accepted) {
      throw new BusinessError("FRIEND_REQUEST_NOT_FOUND");
    }
    this.realtimeService.joinConversation(
      [accepted.requesterId, accepted.addresseeId],
      accepted.conversation.id,
    );
    await this.invalidateSocialFeeds(accepted.requesterId, accepted.addresseeId);
    this.realtimeService.emitRelationshipUpdated(userId, accepted.requesterId);
    this.realtimeService.emitFriendRequestAccepted(accepted.requesterId, {
      requestId: accepted.id,
      addresseeId: accepted.addresseeId,
    });
    return (
      await this.relationships.enrich(userId, [accepted.conversation], (row) => row.partner?.id)
    )[0]!;
  }

  async declineRequest(requestId: string, userId: string): Promise<void> {
    const deleted = await this.friendRepo.deleteIncomingRequest(requestId, userId);
    if (!deleted) {
      throw new BusinessError("FRIEND_REQUEST_NOT_FOUND");
    }
    this.realtimeService.emitRelationshipUpdated(userId, deleted.requesterId);
    this.realtimeService.emitFriendRequestDeclined(deleted.requesterId, {
      requestId: deleted.id,
      addresseeId: userId,
    });
  }

  async cancelRequest(requestId: string, userId: string): Promise<void> {
    const deleted = await this.friendRepo.deleteOutgoingRequest(requestId, userId);
    if (!deleted) {
      throw new BusinessError("FRIEND_REQUEST_NOT_FOUND");
    }
    this.realtimeService.emitRelationshipUpdated(userId, deleted.addresseeId);
    this.realtimeService.emitFriendRequestCancelled(deleted.addresseeId, {
      requestId: deleted.id,
      requesterId: userId,
    });
  }

  async removeFriend(userId: string, friendId: string): Promise<void> {
    if (userId === friendId) throw new BusinessError("BAD_REQUEST");
    if (!(await this.friendRepo.deleteAcceptedPair(userId, friendId))) {
      throw new BusinessError("NOT_FOUND");
    }
    await this.invalidateSocialFeeds(userId, friendId);
    this.realtimeService.emitFriendRemoved(userId, friendId);
    this.realtimeService.emitRelationshipUpdated(userId, friendId);
  }

  private async invalidateSocialFeeds(userAId: string, userBId: string): Promise<void> {
    await this.deleteSocialFeedCaches([userAId, userBId]);
  }

  private async deleteSocialFeedCaches(userIds: string[]): Promise<void> {
    await this.cache.invalidateFeedsBestEffort(
      userIds.flatMap((id) => [storyFeedKey(id), noteFeedKey(id)]),
    );
  }

  async assertCanChat(userId: string, targetId: string): Promise<void> {
    assertContact(await this.relationships.snapshot(userId, targetId));
  }
}
