import type { StoryPreview } from "../../story/types.js";
import type { Call } from "../../call/schema.js";
import type { MessageKind } from "../schema.js";

export interface MessageAttachmentResponse {
  id: string;
  objectKey: string;
  kind: "IMAGE" | "VIDEO" | "AUDIO" | "FILE";
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  previewUrl: string;
  downloadUrl: string;
}

/** Summary arrays are ordered by the newest remaining reaction per emoji, newest first. */
export interface MessageReactionSummary {
  /** Writes are restricted to ALLOWED_MESSAGE_REACTIONS; legacy DB text remains representable. */
  emoji: string;
  count: number;
  userIds: string[];
}

export type ReplyContentCategory = "MESSAGE" | "ATTACHMENT" | "VOICE" | "STORY" | "UNKNOWN";

export interface ReplyAttachmentPreview {
  id: string;
  kind: "IMAGE" | "VIDEO" | "AUDIO" | "FILE";
  fileName: string;
  mimeType: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  previewUrl?: string;
}

export interface ReplyTargetResponse {
  id: string;
  senderId: string;
  sender?: { id: string; username: string; fullName: string; avatarUrl: string | null };
  kind: MessageKind;
  body: string | null;
  deletedAt: Date | null;
  storyPreview?: StoryPreview | null;
  contentCategory: ReplyContentCategory;
  previewAttachment?: ReplyAttachmentPreview;
}

export interface MessageResponse {
  id: string;
  conversationId: string;
  senderId: string;
  sender?: { id: string; username: string; fullName: string; avatarUrl: string | null };
  clientMsgId?: string;
  kind: MessageKind;
  callId?: string | null;
  call?: {
    id: string;
    callerId: string;
    calleeId: Call["calleeId"];
    media: "VOICE" | "VIDEO";
    status: Call["status"];
    startedAt: Date;
    answeredAt: Date | null;
    endedAt: Date | null;
    endReason: string | null;
    durationSecs: number;
    kind?: "GROUP";
    joinedCount?: number;
    hostUserId?: string | null;
    placeholderMessageId?: string;
  };
  body: string | null;
  replyToId: string | null;
  replyTarget?: ReplyTargetResponse | null;
  storyId?: string | null;
  storyPreview?: StoryPreview | null;
  attachments?: MessageAttachmentResponse[];
  reactions?: MessageReactionSummary[];
  isForwarded?: boolean;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
}

export interface MessageTimelineResponse {
  items: MessageResponse[];
  nextCursor?: string;
  hasMore: boolean;
  syncCursor?: string;
  createdIds?: string[];
  removedIds?: string[];
  resetRequired?: boolean;
}

export interface MessageWindowResponse extends MessageTimelineResponse {
  /** True when messages newer than the returned window exist. */
  hasMoreNewer: boolean;
}
