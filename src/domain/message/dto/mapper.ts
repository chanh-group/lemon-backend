import type {
  AttachmentResponseSource,
  MessageResponseSource,
  MessageTimelineResult,
} from "../repository.js";
import type { StorageService } from "../../../utils/storage/store.js";
import { ATTACHMENT_URL_TTL_SECS } from "../constants.js";
import type {
  MessageAttachmentResponse,
  MessageReactionSummary,
  MessageResponse,
  MessageTimelineResponse,
} from "./response.js";

export async function mapAttachmentsToResponse(
  attachments: AttachmentResponseSource[] | undefined,
  storage?: StorageService,
): Promise<MessageAttachmentResponse[] | undefined> {
  if (!attachments || attachments.length === 0) return undefined;
  if (!storage) {
    return attachments.map((att) => ({
      id: att.id,
      objectKey: att.objectKey,
      kind: att.kind,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: Number(att.sizeBytes),
      width: att.width,
      height: att.height,
      durationMs: att.durationMs,
      previewUrl: "",
      downloadUrl: "",
    }));
  }

  return await Promise.all(
    attachments.map(async (att) => {
      try {
        const [{ downloadUrl: previewUrl }, { downloadUrl }] = await Promise.all([
          storage.presignGet({
            objectKey: att.objectKey,
            fileName: att.fileName,
            disposition: "inline",
            mimeType: att.mimeType,
            expiresInSecs: ATTACHMENT_URL_TTL_SECS,
          }),
          storage.presignGet({
            objectKey: att.objectKey,
            fileName: att.fileName,
            disposition: "attachment",
            mimeType: att.mimeType,
            expiresInSecs: ATTACHMENT_URL_TTL_SECS,
          }),
        ]);
        return {
          id: att.id,
          objectKey: att.objectKey,
          kind: att.kind,
          fileName: att.fileName,
          mimeType: att.mimeType,
          sizeBytes: Number(att.sizeBytes),
          width: att.width,
          height: att.height,
          durationMs: att.durationMs,
          previewUrl,
          downloadUrl,
        };
      } catch {
        return {
          id: att.id,
          objectKey: att.objectKey,
          kind: att.kind,
          fileName: att.fileName,
          mimeType: att.mimeType,
          sizeBytes: Number(att.sizeBytes),
          width: att.width,
          height: att.height,
          durationMs: att.durationMs,
          previewUrl: "",
          downloadUrl: "",
        };
      }
    }),
  );
}

export function groupReactions(
  reactions?: { emoji: string; userId: string; createdAt: Date }[],
): MessageReactionSummary[] | undefined {
  if (!reactions || reactions.length === 0) return undefined;
  const map = new Map<string, { userIds: string[]; latest: number }>();
  for (const r of reactions) {
    const group = map.get(r.emoji) ?? { userIds: [], latest: 0 };
    group.userIds.push(r.userId);
    group.latest = Math.max(group.latest, r.createdAt.getTime());
    map.set(r.emoji, group);
  }
  return Array.from(map.entries())
    .sort(
      ([emojiA, a], [emojiB, b]) =>
        b.latest - a.latest || (emojiA < emojiB ? -1 : emojiA > emojiB ? 1 : 0),
    )
    .map(([emoji, { userIds }]) => ({ emoji, count: userIds.length, userIds }));
}

export function toMessageResponse(
  message: MessageResponseSource,
  attachments?: MessageAttachmentResponse[],
  viewerId?: string,
): MessageResponse {
  const reactions = groupReactions(message.reactions);
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    ...(viewerId === message.senderId && message.clientMsgId
      ? { clientMsgId: message.clientMsgId }
      : {}),
    kind: message.kind,
    ...(message.callId && { callId: message.callId }),
    ...(message.call &&
      message.kind === "CALL" && {
        call: {
          id: message.call.id,
          callerId: message.call.callerId,
          calleeId: message.call.calleeId,
          media: message.call.media,
          status: message.call.status,
          startedAt: message.call.startedAt,
          answeredAt: message.call.answeredAt,
          endedAt: message.call.endedAt,
          endReason: message.call.endReason,
          durationSecs: message.call.durationSecs ?? 0,
          ...(message.call.kind === "GROUP" && {
            kind: "GROUP" as const,
            joinedCount: message.call.joinedCount ?? 0,
            hostUserId: message.call.hostUserId ?? null,
            placeholderMessageId: message.id,
          }),
        },
      }),
    body: message.deletedAt ? null : message.body,
    replyToId: message.deletedAt ? null : message.replyToId,
    storyId: message.deletedAt ? null : (message.storyId ?? null),
    storyPreview: message.deletedAt ? null : (message.storyPreview ?? null),
    ...(!message.deletedAt && attachments && { attachments }),
    ...(!message.deletedAt && reactions && { reactions }),
    ...(!message.deletedAt && message.isForwarded && { isForwarded: true }),
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    deletedAt: message.deletedAt,
  };
}

export async function toMessageResponseAsync(
  message: MessageResponseSource,
  storage?: StorageService,
  viewerId?: string,
): Promise<MessageResponse> {
  const attachments = message.deletedAt
    ? undefined
    : await mapAttachmentsToResponse(message.attachments, storage);
  return toMessageResponse(message, attachments, viewerId);
}

export async function toMessageTimelineAsync(
  result: MessageTimelineResult,
  storage?: StorageService,
  viewerId?: string,
): Promise<MessageTimelineResponse> {
  const items = await Promise.all(
    result.items.map((m) => toMessageResponseAsync(m, storage, viewerId)),
  );
  return {
    items,
    ...(result.nextCursor !== undefined && { nextCursor: result.nextCursor }),
    ...(result.syncCursor !== undefined && { syncCursor: result.syncCursor }),
    ...(result.createdIds !== undefined && { createdIds: result.createdIds }),
    ...(result.removedIds !== undefined && { removedIds: result.removedIds }),
    ...(result.resetRequired && { resetRequired: true }),
    hasMore: result.hasMore,
  };
}
