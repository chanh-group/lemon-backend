import type { StoryPreview } from "../story/types.js";
import type {
  Message,
  MessageAttachment,
  MessageCleanupJob,
  MessageKind,
  MessageReaction,
} from "./schema.js";
import type { Call } from "../call/schema.js";
import type { MessageReactionSummary } from "./dto/response.js";

export interface MessageReactionResult {
  reactions: MessageReactionSummary[];
  conversationId: string;
  messageKind: MessageKind;
  directPartnerId?: string;
}

export type MessageWithAttachments = Message & {
  attachments?: MessageAttachment[];
  reactions?: ReactionResponseSource[];
  call?: MessageResponseSource["call"];
};

/** Attachment columns consumed by the response mapper (no bucket/checksum/createdAt). */
export type AttachmentResponseSource = Pick<
  MessageAttachment,
  | "id"
  | "messageId"
  | "kind"
  | "objectKey"
  | "fileName"
  | "mimeType"
  | "sizeBytes"
  | "width"
  | "height"
  | "durationMs"
>;

/** Keep the stored reaction time so every response can apply the same recency order. */
export type ReactionResponseSource = Pick<
  MessageReaction,
  "messageId" | "userId" | "emoji" | "createdAt"
>;

/** Attachment columns consumed when resolving reply target previews. */
export type ReplyAttachmentSource = Pick<
  MessageAttachment,
  | "id"
  | "messageId"
  | "kind"
  | "objectKey"
  | "fileName"
  | "mimeType"
  | "width"
  | "height"
  | "durationMs"
>;

/** Message columns consumed when rendering a reply target. */
export type ReplyTargetMessage = Pick<
  Message,
  "id" | "senderId" | "kind" | "body" | "deletedAt" | "storyPreview"
> & {
  attachments?: ReplyAttachmentSource[];
  contentCategory?: "MESSAGE" | "ATTACHMENT" | "VOICE" | "STORY" | "UNKNOWN";
};

/** Message row plus the projected extras consumed by the response mapper. */
export type MessageResponseSource = Message & {
  attachments?: AttachmentResponseSource[];
  reactions?: ReactionResponseSource[];
  call?: Pick<
    Call,
    | "id"
    | "callerId"
    | "calleeId"
    | "media"
    | "status"
    | "startedAt"
    | "answeredAt"
    | "endedAt"
    | "endReason"
    | "durationSecs"
  > & { kind?: Call["kind"]; joinedCount?: number; hostUserId?: string | null };
};

export interface AttachmentInsertData {
  bucket: string;
  objectKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind?: "IMAGE" | "VIDEO" | "AUDIO" | "FILE";
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  checksum?: string | null;
}

export interface MessageTimelineResult {
  items: MessageResponseSource[];
  nextCursor?: string;
  hasMore: boolean;
  /** False when viewer had no active membership at the query snapshot. */
  authorized?: boolean;
  syncCursor?: string;
  createdIds?: string[];
  removedIds?: string[];
  resetRequired?: boolean;
}

export interface CreatedMessageResult {
  message: MessageWithAttachments;
  isNew: boolean;
}

export interface MessageRepository {
  findSenderProfiles(
    senderIds: string[],
  ): Promise<Array<{ id: string; username: string; fullName: string; avatarUrl: string | null }>>;
  createMessageWithConversationUpdate(messageData: {
    conversationId: string;
    senderId: string;
    body?: string | null;
    kind?: Exclude<MessageKind, "CALL">;
    clientMsgId?: string | null;
    replyToId?: string | null;
    requiredFriendship?: { userAId: string; userBId: string };
    storyId?: string | null;
    storyPreview?: StoryPreview | null;
    attachments?: AttachmentInsertData[];
    isForwarded?: boolean;
    forwardSourceMessageId?: string;
  }): Promise<CreatedMessageResult>;
  findTimeline(
    conversationId: string,
    viewerId: string,
    cursor?: string,
    limit?: number,
    after?: string,
    syncCursor?: string,
  ): Promise<MessageTimelineResult>;
  hideForUser(
    messageId: string,
    userId: string,
  ): Promise<{ conversationId: string; inserted: boolean }>;
  findById(messageId: string, includeDetails?: boolean): Promise<MessageWithAttachments | null>;
  findReplyTargets(
    conversationId: string,
    messageIds: string[],
    viewerId: string,
  ): Promise<ReplyTargetMessage[]>;
  resolveWriteMiss(
    messageId: string,
    userId: string,
    conversationId: string,
  ): Promise<MessageWithAttachments | null>;
  updateBody(
    messageId: string,
    senderId: string,
    body: string,
  ): Promise<MessageWithAttachments | null>;
  softDelete(messageId: string, senderId: string): Promise<MessageWithAttachments | null>;
  queueCleanupCandidates(bucket: string, objectKeys: string[]): Promise<void>;
  claimCleanupJobs(limit: number): Promise<MessageCleanupJob[]>;
  hasLiveObjectReference(bucket: string, objectKey: string): Promise<boolean>;
  finishCleanupJob(id: string): Promise<void>;
  deferCleanupJob(id: string): Promise<void>;
  failCleanupJob(id: string, reason: string): Promise<void>;
  cleanupJobHealth(): Promise<{ pending: number; failed: number; exhausted: number }>;
  findSharedAttachmentReferences(limit: number): Promise<
    Array<{
      id: string;
      bucket: string;
      objectKey: string;
      messageId: string;
      conversationId: string;
      senderId: string;
      sizeBytes: number;
    }>
  >;
  replaceSharedAttachmentKey(
    id: string,
    bucket: string,
    sourceKey: string,
    destinationKey: string,
  ): Promise<boolean>;
  backfillLegacyRevocations(limit: number): Promise<number>;
  reactMessage(userId: string, messageId: string, emoji: string): Promise<MessageReactionResult>;
}

export const MESSAGE_REPOSITORY = Symbol("MESSAGE_REPOSITORY");
