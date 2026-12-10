// Realtime wire payload types — shared by the gateway and RealtimeService.

import type { MessageResponse } from "../message/dto/response.js";
import type { UserSummary } from "../user/dto/response.js";
import type { GroupCallSnapshotResponse } from "../call/dto/response.js";
import type { CallMediaStateDto } from "./dto/request.js";

export interface GroupCallSocketContext {
  userId: string;
  socketId: string;
}

/** Implemented by the group lifecycle service in the next phase. */
export interface GroupCallSocketHandler {
  // Must check membership, call/attempt/state/deadline and the controlling socket before any write.
  handleMediaState(
    context: GroupCallSocketContext,
    dto: CallMediaStateDto,
  ): Promise<GroupCallSnapshotResponse>;
  // May restore authorized room routing only; socket reconnect alone must never mark media JOINED.
  handleSocketConnected(context: GroupCallSocketContext): Promise<void>;
  handleSocketDisconnected(context: GroupCallSocketContext): Promise<void>;
}

export interface SocketUser {
  userId: string;
}

export interface SocketReadyEvent {
  userId: string;
}

export interface UserMessagePayload {
  userId: string;
  payload: MessageResponse;
}

export interface StoryReactionEvent {
  storyId: string;
  user: UserSummary;
  emoji: string;
  createdAt: Date;
}

export interface StoryReactionRemovedEvent {
  storyId: string;
  user: UserSummary;
}

export interface FriendRequestCancelledEvent {
  requestId: string;
  requesterId: string;
}

export interface FriendRequestAcceptedEvent {
  requestId: string;
  addresseeId: string;
}

export interface FriendRequestDeclinedEvent {
  requestId: string;
  addresseeId: string;
}
