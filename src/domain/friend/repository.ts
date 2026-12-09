import type { Friendship } from "./schema.js";
import type { CursorPage } from "../shared.js";
import type { ConversationResponse } from "../conversation/dto/response.js";

export interface AcceptedFriendRequest {
  id: string;
  requesterId: string;
  addresseeId: string;
  conversation: ConversationResponse;
}

export interface DeclinedFriendRequest {
  id: string;
  requesterId: string;
}

export interface CancelledFriendRequest {
  id: string;
  addresseeId: string;
}

export interface FriendUser {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
}

export interface FriendRequestRecord {
  id: string;
  user: FriendUser;
  direction: "incoming" | "outgoing";
  createdAt: Date;
}

export type FriendshipLookup = Pick<Friendship, "id" | "requesterId" | "addresseeId" | "status">;

export interface FriendRepository {
  findByPair(userAId: string, userBId: string): Promise<FriendshipLookup | null>;
  createRequest(
    requesterId: string,
    addresseeId: string,
  ): Promise<{ friendship: FriendshipLookup; created: boolean }>;
  listFriendsPage(
    userId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CursorPage<FriendUser>>;
  getAcceptedFriendIds(userId: string): Promise<string[]>;
  findAcceptedFriendIds(userId: string, candidates: string[]): Promise<Set<string>>;
  listRequestsPage(
    userId: string,
    incomingCursor: string | undefined,
    outgoingCursor: string | undefined,
    limit: number,
  ): Promise<{
    incoming: CursorPage<FriendRequestRecord>;
    outgoing: CursorPage<FriendRequestRecord>;
  }>;
  acceptRequest(requestId: string, addresseeId: string): Promise<AcceptedFriendRequest | null>;
  deleteIncomingRequest(
    requestId: string,
    addresseeId: string,
  ): Promise<DeclinedFriendRequest | null>;
  deleteOutgoingRequest(
    requestId: string,
    requesterId: string,
  ): Promise<CancelledFriendRequest | null>;
  deleteAcceptedPair(userAId: string, userBId: string): Promise<boolean>;
  blockPair(blockerId: string, targetId: string): Promise<void>;
}

export const FRIEND_REPOSITORY = Symbol("FRIEND_REPOSITORY");
