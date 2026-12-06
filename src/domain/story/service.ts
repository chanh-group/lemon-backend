import { Inject, Injectable, Logger } from "@nestjs/common";
import { v7 as uuidv7 } from "uuid";
import {
  BYTES_PER_MB,
  STORY_ALLOWED_IMAGE_MIME,
  STORY_ALLOWED_VIDEO_MIME,
  STORY_FEED_TTL_SECS,
  STORY_MAX_IMAGE_BYTES,
  STORY_MAX_VIDEO_BYTES,
} from "../../utils/cache/constants.js";
import { CACHE_STORE, type CacheStoreExt } from "../../utils/cache/store.js";
import { storyFeedKey } from "../../utils/cache/keys.js";
import { RedisMetricsService } from "../../configs/redis-metrics.js";
import { BusinessError } from "../../utils/errors/business.js";
import { STORAGE_SERVICE, type StorageService } from "../../utils/storage/store.js";
import { ConversationService } from "../conversation/service.js";
import type { MessageResponse } from "../message/dto/response.js";
import { MessageService } from "../message/service.js";
import { RealtimeService } from "../realtime/service.js";
import {
  groupStoriesByUser,
  reviveUserStoryFeed,
  toStoryItemResponse,
  toStoryPreview,
} from "./dto/mapper.js";
import {
  STORY_LEGACY_MEDIA_HEAD_CONCURRENCY,
  STORY_SILENT_LIKE_EMOJI,
  STORY_STORAGE_LIMIT_BYTES,
  type StoryEmoji,
  type StoryReactionKind,
} from "./constants.js";
import type {
  CreateStoryDto,
  ReplyStoryDto,
  UpdateStoryDto,
  UpdateStorySettingsDto,
} from "./dto/request.js";
import type {
  MyStoryReactionResponse,
  StoryItemResponse,
  StoryReactionResponse,
  StoryViewersListResponse,
  UserStoryFeedResponse,
  UserStorySettingsResponse,
} from "./dto/response.js";
import { STORY_REPOSITORY, type StoryRepository } from "./repository.js";
import type { NewStory, Story } from "./schema.js";
import type { CursorPage } from "../shared.js";

const STORY_MEDIA_RULES: Record<
  "IMAGE" | "VIDEO",
  { maxBytes: number; allowedMimes: readonly string[] }
> = {
  IMAGE: { maxBytes: STORY_MAX_IMAGE_BYTES, allowedMimes: STORY_ALLOWED_IMAGE_MIME },
  VIDEO: { maxBytes: STORY_MAX_VIDEO_BYTES, allowedMimes: STORY_ALLOWED_VIDEO_MIME },
};

@Injectable()
export class StoryService {
  private readonly logger = new Logger(StoryService.name);

  constructor(
    @Inject(STORY_REPOSITORY) private readonly storyRepo: StoryRepository,
    @Inject(CACHE_STORE) private readonly cache: CacheStoreExt,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly conversationService: ConversationService,
    private readonly messageService: MessageService,
    private readonly realtimeService: RealtimeService,
    private readonly metrics?: RedisMetricsService,
  ) {}

  private async measureLegacyMedia(userId: string): Promise<void> {
    const rows = await this.storyRepo.findUnmeasuredMedia(userId);
    if (rows.length === 0) return;
    // Legacy rows are unbounded, so measure in bounded chunks. Each object is
    // measured independently: a fulfilled HEAD is recorded (a null HEAD means
    // the object is gone, so size 0), while a rejected one is logged and left
    // NULL so the next sweep retries it instead of persisting a bogus 0.
    const measured: Array<{ id: string; sizeBytes: number }> = [];
    for (let i = 0; i < rows.length; i += STORY_LEGACY_MEDIA_HEAD_CONCURRENCY) {
      const chunk = rows.slice(i, i + STORY_LEGACY_MEDIA_HEAD_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map((row) => this.storage.headObject(row.objectKey)),
      );
      settled.forEach((result, index) => {
        const row = chunk[index]!;
        if (result.status === "rejected") {
          this.logger.warn("Legacy media HEAD failed, leaving unmeasured for retry", {
            storyId: row.id,
            err: result.reason,
          });
          return;
        }
        measured.push({ id: row.id, sizeBytes: result.value?.contentLength ?? 0 });
      });
    }
    await this.storyRepo.setMediaSizes(measured);
  }

  async getStorageUsage(userId: string): Promise<{ usedBytes: number; limitBytes: number }> {
    await this.measureLegacyMedia(userId);
    return {
      usedBytes: await this.storyRepo.getStorageUsage(userId),
      limitBytes: STORY_STORAGE_LIMIT_BYTES,
    };
  }

  async createStory(userId: string, dto: CreateStoryDto): Promise<StoryItemResponse> {
    const isMedia = dto.kind === "IMAGE" || dto.kind === "VIDEO";

    if (isMedia) {
      if (!dto.objectKey) {
        throw new BusinessError("INVALID_MEDIA_TYPE");
      }
      if (!dto.objectKey.startsWith(`stories/${userId}/`)) {
        throw new BusinessError("INVALID_OBJECT_KEY");
      }
    }

    const caption = dto.caption?.trim() || null;
    const background = dto.background?.trim() || null;
    if (dto.kind === "TEXT" && !caption && !background) {
      throw new BusinessError("TEXT_STORY_REQUIRES_CONTENT");
    }

    // The storage head and the friend lookup are independent — batch them.
    const [head, friendIds] = await Promise.all([
      isMedia && dto.objectKey ? this.storage.headObject(dto.objectKey) : Promise.resolve(null),
      this.storyRepo.getFriendUserIds(userId),
    ]);

    let bucket: string | null = null;
    if (isMedia) {
      if (!head) {
        throw new BusinessError("OBJECT_NOT_UPLOADED");
      }

      const rules = dto.kind === "IMAGE" ? STORY_MEDIA_RULES.IMAGE : STORY_MEDIA_RULES.VIDEO;
      if (head.contentLength > rules.maxBytes) {
        throw new BusinessError("FILE_TOO_LARGE", {
          maxMb: String(Math.floor(rules.maxBytes / BYTES_PER_MB)),
        });
      }
      if (!rules.allowedMimes.includes(head.contentType)) {
        throw new BusinessError("FILE_TYPE_NOT_ALLOWED", { mimeType: head.contentType });
      }

      bucket = this.storage.getBucket();
    }

    const audienceMode = dto.audienceMode ?? "ALL_FRIENDS";
    let audienceUserIds: string[] | undefined = undefined;

    if (audienceMode !== "ALL_FRIENDS") {
      const requested = Array.from(new Set(dto.audienceUserIds ?? []));
      const friendSet = new Set(friendIds);
      // A stale or invalid exclusion must not silently turn into a wider audience.
      if (requested.length === 0 || requested.some((id) => id === userId || !friendSet.has(id))) {
        throw new BusinessError("BAD_REQUEST");
      }
      audienceUserIds = requested;
    }

    const newStoryData: Omit<NewStory, "createdAt" | "expiresAt"> = {
      userId,
      kind: dto.kind,
      bucket,
      objectKey: isMedia ? (dto.objectKey ?? null) : null,
      mimeType: isMedia ? (head?.contentType ?? null) : null,
      mediaSizeBytes: isMedia ? (head?.contentLength ?? null) : null,
      width: dto.width ?? null,
      height: dto.height ?? null,
      durationMs: dto.durationMs ?? null,
      caption,
      background,
      allowReplies: dto.allowReplies ?? true,
      allowReactions: dto.allowReactions ?? true,
      audienceMode,
    };

    await this.measureLegacyMedia(userId);
    const created = await this.storyRepo.create(newStoryData, audienceUserIds);

    // Invalidate feed cache for affected viewers only
    if (audienceMode === "CUSTOM" && audienceUserIds) {
      await this.cache.invalidateFeedsBestEffort([userId, ...audienceUserIds].map(storyFeedKey));
    } else if (audienceMode === "EXCLUDE" && audienceUserIds) {
      const excludedSet = new Set(audienceUserIds);
      const targetFriendIds = friendIds.filter((id) => !excludedSet.has(id));
      await this.cache.invalidateFeedsBestEffort([userId, ...targetFriendIds].map(storyFeedKey));
    } else {
      await this.cache.invalidateFeedsBestEffort([userId, ...friendIds].map(storyFeedKey));
    }

    this.logger.log("Story created successfully", { storyId: created.id, userId, kind: dto.kind });

    return toStoryItemResponse(created, false);
  }

  async getFeed(userId: string): Promise<UserStoryFeedResponse[]> {
    const cacheKey = storyFeedKey(userId);
    const [friendIds, cached] = await Promise.all([
      this.storyRepo.getFriendUserIds(userId),
      this.cache.getBestEffort<UserStoryFeedResponse[]>(cacheKey),
    ]);
    const targetUserIds = [userId, ...friendIds];
    const visibleUserIds = new Set(targetUserIds);
    this.metrics?.recordLookup("story_feed", cached === null ? "miss" : "hit");
    if (cached) {
      return this.reviveVisibleFeed(cached, visibleUserIds);
    }

    // The revive keeps values polled mid-fill on the same visibility + date
    // contract as the cache-hit path above.
    return this.cache.loadFeedBestEffort(
      cacheKey,
      STORY_FEED_TTL_SECS,
      async () => {
        const [stories, usersMap] = await Promise.all([
          this.storyRepo.findActiveByUserIds(targetUserIds, userId),
          this.storyRepo.findUsersByIds(targetUserIds),
        ]);
        const storyIds = stories.map((s) => s.id);
        const [viewedStoryIds, userReactionsMap] = await Promise.all([
          this.storyRepo.findViewedStoryIds(userId, storyIds),
          this.storyRepo.findUserReactions(userId, storyIds),
        ]);
        return groupStoriesByUser(usersMap, stories, viewedStoryIds, userReactionsMap);
      },
      (raw) => this.reviveVisibleFeed(raw, visibleUserIds),
    );
  }

  /** Shared by the cache-hit and mid-fill paths: visibility filter + date revival. */
  private reviveVisibleFeed(raw: unknown, visibleUserIds: Set<string>): UserStoryFeedResponse[] {
    const entries = Array.isArray(raw) ? (raw as UserStoryFeedResponse[]) : [];
    return reviveUserStoryFeed(entries.filter((entry) => visibleUserIds.has(entry.user.id)));
  }

  async getStoryById(userId: string, storyId: string): Promise<StoryItemResponse> {
    let story = await this.storyRepo.findActiveById(storyId);
    if (story) {
      await this.assertCanViewStory(story, userId, "STORY_VIEW_FORBIDDEN");
    } else {
      // Archived stories (the owner's "Archive" section) can only be reopened by
      // their owner, matching getMediaUrl. Archive viewers still need this endpoint
      // to fetch the latest reactions and views for the viewer.
      const own = await this.storyRepo.findById(storyId);
      if (!own || !own.archivedAt || own.userId !== userId) {
        throw new BusinessError("STORY_NOT_FOUND");
      }
      story = own;
    }

    const [viewedIds, userReactionsMap, reactionsCountMap] = await Promise.all([
      this.storyRepo.findViewedStoryIds(userId, [storyId]),
      this.storyRepo.findUserReactions(userId, [storyId]),
      this.storyRepo.countReactions([storyId]),
    ]);

    const myReaction = userReactionsMap.get(storyId);

    return toStoryItemResponse(
      story,
      viewedIds.has(storyId),
      myReaction?.emoji ?? null,
      reactionsCountMap.get(storyId) ?? 0,
      myReaction?.kind ?? null,
    );
  }

  async getMediaUrl(userId: string, storyId: string): Promise<{ url: string }> {
    const story = await this.storyRepo.findById(storyId);
    if (!story || story.deletedAt || !story.objectKey) throw new BusinessError("STORY_NOT_FOUND");
    if (story.archivedAt || story.expiresAt <= new Date()) {
      if (story.userId !== userId || !story.archivedAt) throw new BusinessError("STORY_NOT_FOUND");
    } else {
      await this.assertCanViewStory(story, userId, "STORY_VIEW_FORBIDDEN");
    }
    const { downloadUrl } = await this.storage.presignGet({
      objectKey: story.objectKey,
      disposition: "inline",
      ...(story.mimeType && { mimeType: story.mimeType }),
    });
    return { url: downloadUrl };
  }

  async updateStory(
    userId: string,
    storyId: string,
    dto: UpdateStoryDto,
  ): Promise<StoryItemResponse> {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) throw new BusinessError("STORY_NOT_FOUND");
    if (story.userId !== userId) throw new BusinessError("STORY_DELETE_FORBIDDEN");
    const caption = dto.caption === undefined ? story.caption : dto.caption.trim() || null;
    const background =
      dto.background === undefined ? story.background : dto.background.trim() || null;
    if (story.kind === "TEXT" && !caption && !background)
      throw new BusinessError("TEXT_STORY_REQUIRES_CONTENT");
    const updated = await this.storyRepo.updateActive(storyId, userId, {
      ...(dto.caption !== undefined && { caption }),
      ...(dto.background !== undefined && { background }),
      ...(dto.allowReplies !== undefined && { allowReplies: dto.allowReplies }),
      ...(dto.allowReactions !== undefined && { allowReactions: dto.allowReactions }),
    });
    if (!updated) throw new BusinessError("STORY_NOT_FOUND");
    const friends = await this.storyRepo.getFriendUserIds(userId);
    await this.cache.invalidateFeedsBestEffort([userId, ...friends].map(storyFeedKey));
    return toStoryItemResponse(updated);
  }

  async viewStory(userId: string, storyId: string): Promise<void> {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId === userId) {
      return;
    }

    await this.assertCanViewStory(story, userId, "STORY_VIEW_FORBIDDEN");

    const settings = await this.storyRepo.getUserStorySettings(userId);
    const anonymous = !settings.viewedReceiptsEnabled;

    await this.storyRepo.markAsViewed(storyId, userId, anonymous);
    await this.cache.invalidateFeedsBestEffort([storyFeedKey(userId)]);
  }

  async getViewers(
    userId: string,
    storyId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<StoryViewersListResponse> {
    const story = await this.storyRepo.findById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId !== userId) {
      throw new BusinessError("STORY_VIEWERS_FORBIDDEN");
    }

    return this.storyRepo.findViewersByStoryId(storyId, cursor, limit);
  }

  async deleteStory(userId: string, storyId: string): Promise<void> {
    const story = await this.storyRepo.findById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId !== userId) {
      throw new BusinessError("STORY_DELETE_FORBIDDEN");
    }

    const deleted = await this.storyRepo.markDeleted(storyId);
    if (!deleted) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    const friendIds = await this.storyRepo.getFriendUserIds(userId);
    await this.cache.invalidateFeedsBestEffort([userId, ...friendIds].map(storyFeedKey));

    this.logger.log("Story deleted", { storyId, userId });
  }

  async reactStory(
    userId: string,
    storyId: string,
    emoji: StoryEmoji,
  ): Promise<MyStoryReactionResponse> {
    return this.saveReaction(userId, storyId, emoji, "REACTION", true);
  }

  async likeStory(userId: string, storyId: string): Promise<MyStoryReactionResponse> {
    return this.saveReaction(userId, storyId, STORY_SILENT_LIKE_EMOJI, "LIKE", false);
  }

  private async saveReaction(
    userId: string,
    storyId: string,
    emoji: string,
    kind: StoryReactionKind,
    mirrorToConversation: boolean,
  ): Promise<MyStoryReactionResponse> {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId === userId) {
      throw new BusinessError("CANNOT_REACT_OWN_STORY");
    }

    await this.assertCanViewStory(story, userId, "STORY_REACT_FORBIDDEN");

    if (!story.allowReactions) {
      throw new BusinessError("STORY_INTERACTIONS_DISABLED");
    }

    const settings = await this.storyRepo.getUserStorySettings(userId);
    const anonymous = !settings.viewedReceiptsEnabled;

    const { reaction, isNew } = await this.storyRepo.addReactionWithView(
      storyId,
      userId,
      emoji,
      kind,
      anonymous,
    );

    const [, usersMap] = await Promise.all([
      this.cache.invalidateFeedsBestEffort([storyFeedKey(userId), storyFeedKey(story.userId)]),
      this.storyRepo.findUsersByIds([userId]),
    ]);
    const userSummary = usersMap.get(userId);
    if (userSummary) {
      const payload = {
        storyId,
        user: userSummary,
        emoji,
        kind,
        createdAt: reaction.createdAt,
      };
      this.realtimeService.emitStoryReaction(story.userId, payload);
      this.realtimeService.emitStoryReaction(userId, payload);
    }

    if (mirrorToConversation && isNew) {
      await this.mirrorReactionToDirectConversation(userId, story, emoji);
    }

    return {
      storyId: reaction.storyId,
      emoji: reaction.emoji,
      kind: reaction.kind,
      createdAt: reaction.createdAt,
    };
  }

  async unlikeStory(userId: string, storyId: string): Promise<void> {
    const removed = await this.storyRepo.deleteReaction(storyId, userId, "LIKE");
    if (!removed) throw new BusinessError("NOT_FOUND");
    await this.cache.invalidateFeedsBestEffort([storyFeedKey(userId)]);
  }

  private async mirrorReactionToDirectConversation(
    userId: string,
    story: Story,
    emoji: string,
  ): Promise<void> {
    try {
      const conv = await this.conversationService.getOrCreateDirect(userId, story.userId);
      await this.messageService.sendMessage(
        userId,
        conv.id,
        { kind: "TEXT", body: emoji, clientMsgId: uuidv7() },
        { kind: "STORY_REACTION", storyId: story.id, storyPreview: toStoryPreview(story) },
      );
    } catch (err) {
      this.logger.warn("Failed to mirror the story reaction into the direct conversation", {
        storyId: story.id,
        userId,
        err,
      });
    }
  }

  async unreactStory(userId: string, storyId: string): Promise<void> {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId === userId) {
      throw new BusinessError("CANNOT_REACT_OWN_STORY");
    }

    await this.assertCanViewStory(story, userId, "STORY_REACT_FORBIDDEN");

    const removed = await this.storyRepo.deleteReaction(storyId, userId);
    if (!removed) {
      return;
    }

    const [, usersMap] = await Promise.all([
      this.cache.invalidateFeedsBestEffort([storyFeedKey(userId), storyFeedKey(story.userId)]),
      this.storyRepo.findUsersByIds([userId]),
    ]);
    const userSummary = usersMap.get(userId);
    if (userSummary) {
      const payload = { storyId, user: userSummary };
      this.realtimeService.emitStoryReactionRemoved(story.userId, payload);
      this.realtimeService.emitStoryReactionRemoved(userId, payload);
    }
  }

  async getReactions(
    userId: string,
    storyId: string,
    cursor: string | undefined,
    limit: number,
    kind?: StoryReactionKind,
  ): Promise<
    CursorPage<StoryReactionResponse> & {
      totalCount: number;
      summary: Array<{ emoji: string; count: number }>;
    }
  > {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId !== userId) {
      throw new BusinessError("STORY_REACTIONS_FORBIDDEN");
    }

    const [page, summary] = await Promise.all([
      this.storyRepo.findReactionsByStoryId(storyId, cursor, limit, kind),
      this.storyRepo.summarizeReactions(storyId, kind),
    ]);
    return { ...page, summary, totalCount: summary.reduce((sum, item) => sum + item.count, 0) };
  }

  async replyStory(userId: string, storyId: string, dto: ReplyStoryDto): Promise<MessageResponse> {
    const story = await this.storyRepo.findActiveById(storyId);
    if (!story) {
      throw new BusinessError("STORY_NOT_FOUND");
    }

    if (story.userId === userId) {
      throw new BusinessError("CANNOT_REPLY_OWN_STORY");
    }

    await this.assertCanViewStory(story, userId, "STORY_REPLY_FORBIDDEN");

    if (!story.allowReplies) {
      throw new BusinessError("STORY_INTERACTIONS_DISABLED");
    }

    const settings = await this.storyRepo.getUserStorySettings(userId);
    const anonymous = !settings.viewedReceiptsEnabled;

    const [, conv] = await Promise.all([
      this.storyRepo.markAsViewed(storyId, userId, anonymous),
      this.conversationService.getOrCreateDirect(userId, story.userId),
    ]);
    const storyPreview = toStoryPreview(story);

    const message = await this.messageService.sendMessage(
      userId,
      conv.id,
      { kind: "TEXT", body: dto.body, clientMsgId: uuidv7() },
      { kind: "STORY_REPLY", storyId: story.id, storyPreview },
    );

    await this.cache.invalidateFeedsBestEffort([storyFeedKey(userId)]);

    return message;
  }

  // Settings
  async getStorySettings(userId: string): Promise<UserStorySettingsResponse> {
    return this.toStorySettingsResponse(await this.storyRepo.getUserStorySettings(userId));
  }

  async updateStorySettings(
    userId: string,
    dto: UpdateStorySettingsDto,
  ): Promise<UserStorySettingsResponse> {
    return this.toStorySettingsResponse(await this.storyRepo.upsertUserStorySettings(userId, dto));
  }

  private toStorySettingsResponse(settings: {
    viewedReceiptsEnabled: boolean;
    archiveEnabled: boolean;
    archiveDurationSecs: number | null;
  }): UserStorySettingsResponse {
    return {
      viewedReceiptsEnabled: settings.viewedReceiptsEnabled,
      archiveEnabled: settings.archiveEnabled,
      archiveDurationSecs: settings.archiveDurationSecs,
    };
  }

  // Archives
  async getArchivedStories(
    userId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CursorPage<StoryItemResponse>> {
    return this.storyRepo.findArchivedStoriesByUserId(userId, cursor, limit);
  }

  private async assertCanViewStory(
    story: Story,
    viewerId: string,
    forbiddenCode:
      | "STORY_VIEW_FORBIDDEN"
      | "STORY_REACT_FORBIDDEN"
      | "STORY_REPLY_FORBIDDEN" = "STORY_VIEW_FORBIDDEN",
  ): Promise<void> {
    if (story.userId === viewerId) return;

    if (story.audienceMode === "ALL_FRIENDS") {
      const isFriend = await this.storyRepo.isAcceptedFriend(story.userId, viewerId);
      if (!isFriend) {
        throw new BusinessError(forbiddenCode);
      }
      return;
    }

    if (story.audienceMode === "CUSTOM") {
      const [isFriend, isAudience] = await Promise.all([
        this.storyRepo.isAcceptedFriend(story.userId, viewerId),
        this.storyRepo.isStoryAudience(story.id, viewerId),
      ]);
      if (!isFriend || !isAudience) {
        throw new BusinessError(forbiddenCode);
      }
      return;
    }

    if (story.audienceMode === "EXCLUDE") {
      const [isFriend, isExcluded] = await Promise.all([
        this.storyRepo.isAcceptedFriend(story.userId, viewerId),
        this.storyRepo.isStoryAudience(story.id, viewerId),
      ]);
      if (!isFriend || isExcluded) {
        throw new BusinessError(forbiddenCode);
      }
      return;
    }
  }
}
