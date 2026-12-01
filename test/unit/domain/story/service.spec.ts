import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { StoryService } from "../../../../src/domain/story/service.js";
import type { StoryRepository } from "../../../../src/domain/story/repository.js";
import type { NewStory, Story } from "../../../../src/domain/story/schema.js";
import type { CacheStoreExt } from "../../../../src/utils/cache/store.js";
import type { StorageService } from "../../../../src/utils/storage/store.js";
import type { ConversationService } from "../../../../src/domain/conversation/service.js";
import type { MessageService } from "../../../../src/domain/message/service.js";
import type { RealtimeService } from "../../../../src/domain/realtime/service.js";
import type { CreateStoryDto } from "../../../../src/domain/story/dto/request.js";
import type { UserStoryFeedResponse } from "../../../../src/domain/story/dto/response.js";

describe("StoryService", () => {
  let service: StoryService;

  let createStoryMock: Mock;
  let updateActiveMock: Mock;
  let findByIdMock: Mock;
  let findActiveByIdMock: Mock;
  let findActiveByUserIdsMock: Mock;
  let findUsersByIdsMock: Mock;
  let findViewersByStoryIdMock: Mock;
  let findViewedStoryIdsMock: Mock;
  let markAsViewedMock: Mock;
  let markDeletedMock: Mock;
  let getFriendUserIdsMock: Mock;
  let isAcceptedFriendMock: Mock;
  let findPurgeableMock: Mock;
  let deleteByIdsMock: Mock;
  let addReactionWithViewMock: Mock;
  let deleteReactionMock: Mock;
  let findReactionsByStoryIdMock: Mock;
  let findUserReactionsMock: Mock;
  let countReactionsMock: Mock;
  let archiveStoriesMock: Mock;
  let getUserStorySettingsMock: Mock;
  let upsertUserStorySettingsMock: Mock;
  let findStoryAudienceUserIdsMock: Mock;
  let isStoryAudienceMock: Mock;
  let findArchivedStoriesByUserIdMock: Mock;

  let getBestEffortMock: Mock;
  let setBestEffortMock: Mock;
  let loadFeedBestEffortMock: Mock;
  let deleteBestEffortMock: Mock;
  let deleteManyBestEffortMock: Mock;

  let presignGetMock: Mock;
  let headObjectMock: Mock;
  let getBucketMock: Mock;
  let storageMock: StorageService;

  let getOrCreateDirectMock: Mock;
  let conversationServiceMock: ConversationService;
  let sendMessageMock: Mock;
  let messageServiceMock: MessageService;
  let emitStoryReactionMock: Mock;
  let emitStoryReactionRemovedMock: Mock;
  let realtimeServiceMock: RealtimeService;

  const mockStory: Story = {
    id: "0193a2b1-0000-7000-8000-000000000001",
    userId: "user-owner-1",
    kind: "IMAGE",
    bucket: "lemon-stories",
    objectKey: "stories/user-owner-1/photo.jpg",
    mimeType: "image/jpeg",
    mediaSizeBytes: 1024,
    width: 1080,
    height: 1920,
    durationMs: null,
    caption: "A sunny day",
    background: null,
    allowReplies: true,
    allowReactions: true,
    audienceMode: "ALL_FRIENDS",
    archivedAt: null,
    createdAt: new Date("2026-10-14T00:00:00Z"),
    expiresAt: new Date("2026-10-15T00:00:00Z"),
    deletedAt: null,
  };

  /** JSON-shaped feed entry as it comes out of the cache (string dates). */
  const makeRawFeedEntry = (userId: string): unknown => ({
    user: { id: userId, username: `u-${userId}`, fullName: `User ${userId}`, avatarUrl: null },
    stories: [
      {
        id: `story-${userId}`,
        userId,
        kind: "TEXT",
        bucket: null,
        objectKey: null,
        mimeType: null,
        width: null,
        height: null,
        durationMs: null,
        caption: "hello",
        background: null,
        createdAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2026-11-02T00:00:00.000Z",
        archivedAt: null,
      },
    ],
  });

  beforeEach(() => {
    createStoryMock = vi.fn().mockImplementation((data: NewStory, _audienceIds?: string[]) =>
      Promise.resolve({
        ...mockStory,
        ...data,
        id: "story-id-new",
      }),
    );
    updateActiveMock = vi.fn().mockResolvedValue(mockStory);
    findByIdMock = vi.fn().mockResolvedValue(mockStory);
    findActiveByIdMock = vi.fn().mockResolvedValue(mockStory);
    findActiveByUserIdsMock = vi.fn().mockResolvedValue([mockStory]);
    findUsersByIdsMock = vi.fn().mockResolvedValue(
      new Map([
        [
          "user-owner-1",
          {
            id: "user-owner-1",
            username: "owner",
            fullName: "Owner User",
            avatarUrl: null,
          },
        ],
      ]),
    );
    findViewersByStoryIdMock = vi.fn().mockResolvedValue({
      items: [
        {
          user: {
            id: "viewer-1",
            username: "friend1",
            fullName: "Friend One",
            avatarUrl: null,
          },
          viewedAt: new Date(),
        },
      ],
      nextCursor: null,
      hasMore: false,
      totalViewsCount: 1,
    });
    findViewedStoryIdsMock = vi.fn().mockResolvedValue(new Set());
    markAsViewedMock = vi.fn().mockResolvedValue(undefined);
    markDeletedMock = vi.fn().mockResolvedValue(true);
    getFriendUserIdsMock = vi.fn().mockResolvedValue(["friend-1", "friend-2"]);
    isAcceptedFriendMock = vi.fn().mockResolvedValue(true);
    findPurgeableMock = vi.fn().mockResolvedValue([]);
    deleteByIdsMock = vi.fn().mockResolvedValue(0);
    archiveStoriesMock = vi.fn().mockResolvedValue(1);
    addReactionWithViewMock = vi.fn().mockResolvedValue({
      reaction: {
        storyId: "story-1",
        userId: "user-1",
        emoji: "❤️",
        kind: "REACTION",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      isNew: true,
    });
    deleteReactionMock = vi.fn().mockResolvedValue(true);
    findReactionsByStoryIdMock = vi.fn().mockResolvedValue({ items: [], hasMore: false });
    findUserReactionsMock = vi.fn().mockResolvedValue(new Map());
    countReactionsMock = vi.fn().mockResolvedValue(new Map());

    getUserStorySettingsMock = vi.fn().mockResolvedValue({
      userId: "user-1",
      viewedReceiptsEnabled: true,
      archiveEnabled: true,
      archiveDurationSecs: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    upsertUserStorySettingsMock = vi.fn().mockImplementation((userId, data) =>
      Promise.resolve({
        userId,
        viewedReceiptsEnabled: true,
        archiveEnabled: true,
        archiveDurationSecs: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      }),
    );
    findStoryAudienceUserIdsMock = vi.fn().mockResolvedValue([]);
    isStoryAudienceMock = vi.fn().mockResolvedValue(true);
    findArchivedStoriesByUserIdMock = vi.fn().mockResolvedValue({ items: [], hasMore: false });

    getBestEffortMock = vi.fn().mockResolvedValue(null);
    setBestEffortMock = vi.fn().mockResolvedValue(undefined);
    loadFeedBestEffortMock = vi.fn((_key: string, _ttl: number, load: () => Promise<unknown>) =>
      load(),
    );
    deleteBestEffortMock = vi.fn().mockResolvedValue(undefined);
    deleteManyBestEffortMock = vi.fn().mockResolvedValue(undefined);

    headObjectMock = vi.fn().mockResolvedValue({ contentLength: 1000, contentType: "image/jpeg" });
    getBucketMock = vi.fn().mockReturnValue("lemon-stories");
    presignGetMock = vi.fn();
    storageMock = {
      presignPut: vi.fn(),
      presignGet: presignGetMock,
      putObject: vi.fn(),
      copyObject: vi.fn(),
      headObject: headObjectMock,
      getObject: vi.fn(),
      deleteObjects: vi.fn(),
      getBucket: getBucketMock,
    };

    const mockRepo: StoryRepository = {
      create: createStoryMock,
      findUnmeasuredMedia: vi.fn().mockResolvedValue([]),
      setMediaSizes: vi.fn().mockResolvedValue(undefined),
      getStorageUsage: vi.fn().mockResolvedValue(0),
      updateActive: updateActiveMock,
      findById: findByIdMock,
      findViewableByIds: vi.fn().mockResolvedValue([]),
      findActiveById: findActiveByIdMock,
      findActiveByUserIds: findActiveByUserIdsMock,
      findUsersByIds: findUsersByIdsMock,
      findViewersByStoryId: findViewersByStoryIdMock,
      findViewedStoryIds: findViewedStoryIdsMock,
      markAsViewed: markAsViewedMock,
      markDeleted: markDeletedMock,
      getFriendUserIds: getFriendUserIdsMock,
      isAcceptedFriend: isAcceptedFriendMock,
      findPurgeable: findPurgeableMock,
      deleteByIds: deleteByIdsMock,
      archiveStories: archiveStoriesMock,
      addReactionWithView: addReactionWithViewMock,
      deleteReaction: deleteReactionMock,
      findReactionsByStoryId: findReactionsByStoryIdMock,
      summarizeReactions: vi.fn().mockResolvedValue([]),
      findUserReactions: findUserReactionsMock,
      countReactions: countReactionsMock,
      getUserStorySettings: getUserStorySettingsMock,
      upsertUserStorySettings: upsertUserStorySettingsMock,
      findStoryAudienceUserIds: findStoryAudienceUserIdsMock,
      isStoryAudience: isStoryAudienceMock,
      findArchivedStoriesByUserId: findArchivedStoriesByUserIdMock,
    };

    const mockCache = {
      getBestEffort: getBestEffortMock,
      setBestEffort: setBestEffortMock,
      deleteBestEffort: deleteBestEffortMock,
      deleteManyBestEffort: deleteManyBestEffortMock,
      invalidateFeedsBestEffort: deleteManyBestEffortMock,
      loadFeedBestEffort: loadFeedBestEffortMock,
    } as unknown as CacheStoreExt;

    getOrCreateDirectMock = vi.fn().mockResolvedValue({ id: "conv-1" });
    conversationServiceMock = {
      getOrCreateDirect: getOrCreateDirectMock,
    } as unknown as ConversationService;

    sendMessageMock = vi.fn().mockResolvedValue({ id: "msg-1" });
    messageServiceMock = {
      sendMessage: sendMessageMock,
    } as unknown as MessageService;

    emitStoryReactionMock = vi.fn();
    emitStoryReactionRemovedMock = vi.fn();
    realtimeServiceMock = {
      emitStoryReaction: emitStoryReactionMock,
      emitStoryReactionRemoved: emitStoryReactionRemovedMock,
    } as unknown as RealtimeService;

    service = new StoryService(
      mockRepo,
      mockCache,
      storageMock,
      conversationServiceMock,
      messageServiceMock,
      realtimeServiceMock,
    );
  });

  describe("getFeed", () => {
    it("reuses the friend ids fetched for the cache lookup inside the feed loader", async () => {
      await service.getFeed("user-1");

      expect(getFriendUserIdsMock).toHaveBeenCalledTimes(1);
      expect(findActiveByUserIdsMock).toHaveBeenCalledWith(
        ["user-1", "friend-1", "friend-2"],
        "user-1",
      );
      expect(findUsersByIdsMock).toHaveBeenCalledWith(["user-1", "friend-1", "friend-2"]);
    });

    it("filters cached entries down to visible users on a cache hit", async () => {
      getBestEffortMock.mockResolvedValueOnce([
        makeRawFeedEntry("friend-1"),
        makeRawFeedEntry("stranger-1"),
      ]);

      const result = await service.getFeed("user-1");

      expect(result.map((entry) => entry.user.id)).toEqual(["friend-1"]);
      expect(result[0].stories[0].createdAt).toBeInstanceOf(Date);
    });

    it("passes a revive to loadFeedBestEffort that applies the same filter and date revival to mid-fill values", async () => {
      await service.getFeed("user-1");

      expect(loadFeedBestEffortMock).toHaveBeenCalledTimes(1);
      const revive = loadFeedBestEffortMock.mock.calls[0][3] as (
        raw: unknown,
      ) => UserStoryFeedResponse[];
      expect(typeof revive).toBe("function");

      const revived = revive([makeRawFeedEntry("friend-1"), makeRawFeedEntry("stranger-1")]);
      expect(revived.map((entry) => entry.user.id)).toEqual(["friend-1"]);
      expect(revived[0].stories[0].createdAt).toBeInstanceOf(Date);
      expect(revived[0].stories[0].expiresAt).toBeInstanceOf(Date);
      expect(revived[0].stories[0].archivedAt).toBeNull();
    });
  });

  describe("updateStory", () => {
    it("updates an owner's active story and invalidates friend feeds", async () => {
      await service.updateStory("user-owner-1", mockStory.id, {
        caption: " Changed ",
        allowReplies: false,
      });
      expect(updateActiveMock).toHaveBeenCalledWith(mockStory.id, "user-owner-1", {
        caption: "Changed",
        allowReplies: false,
      });
      expect(deleteManyBestEffortMock).toHaveBeenCalledOnce();
    });
    it("rejects edits from another user", async () => {
      await expect(
        service.updateStory("friend-1", mockStory.id, { caption: "Changed" }),
      ).rejects.toThrow();
      expect(updateActiveMock).not.toHaveBeenCalled();
    });
    it("rejects edits after expiry", async () => {
      findActiveByIdMock.mockResolvedValue(null);
      await expect(
        service.updateStory("user-owner-1", mockStory.id, { caption: "Changed" }),
      ).rejects.toThrow();
      expect(updateActiveMock).not.toHaveBeenCalled();
    });
    it("rejects an empty text story", async () => {
      findActiveByIdMock.mockResolvedValue({ ...mockStory, kind: "TEXT", background: null });
      await expect(
        service.updateStory("user-owner-1", mockStory.id, { caption: "  " }),
      ).rejects.toThrow();
      expect(updateActiveMock).not.toHaveBeenCalled();
    });
  });

  describe("story media access", () => {
    it("does not sign a custom-audience story after friendship ends", async () => {
      findByIdMock.mockResolvedValue({
        ...mockStory,
        audienceMode: "CUSTOM",
        expiresAt: new Date(Date.now() + 60_000),
      });
      isStoryAudienceMock.mockResolvedValue(true);
      isAcceptedFriendMock.mockResolvedValue(false);
      await expect(service.getMediaUrl("former-friend", mockStory.id)).rejects.toThrow();
      expect(presignGetMock).not.toHaveBeenCalled();
    });
    it("signs media for an authorized friend", async () => {
      findByIdMock.mockResolvedValue({ ...mockStory, expiresAt: new Date(Date.now() + 60_000) });
      presignGetMock.mockResolvedValue({ downloadUrl: "https://storage.example/signed" });
      await expect(service.getMediaUrl("friend-1", mockStory.id)).resolves.toEqual({
        url: "https://storage.example/signed",
      });
      expect(presignGetMock).toHaveBeenCalledOnce();
    });

    it("checks friendship and exclusions concurrently for exclude audiences", async () => {
      findByIdMock.mockResolvedValue({
        ...mockStory,
        audienceMode: "EXCLUDE",
        expiresAt: new Date(Date.now() + 60_000),
      });
      let resolveFriendship!: (value: boolean) => void;
      let resolveAudience!: (value: boolean) => void;
      isAcceptedFriendMock.mockReturnValue(
        new Promise<boolean>((resolve) => {
          resolveFriendship = resolve;
        }),
      );
      isStoryAudienceMock.mockReturnValue(
        new Promise<boolean>((resolve) => {
          resolveAudience = resolve;
        }),
      );
      presignGetMock.mockResolvedValue({ downloadUrl: "https://storage.example/signed" });

      const result = service.getMediaUrl("friend-1", mockStory.id);
      await vi.waitFor(() => {
        expect(isAcceptedFriendMock).toHaveBeenCalledOnce();
        expect(isStoryAudienceMock).toHaveBeenCalledOnce();
      });
      resolveFriendship(true);
      resolveAudience(false);

      await expect(result).resolves.toMatchObject({ url: expect.any(String) });
    });

    it("does not sign media for an unauthorized viewer", async () => {
      findByIdMock.mockResolvedValue({ ...mockStory, expiresAt: new Date(Date.now() + 60_000) });
      isAcceptedFriendMock.mockResolvedValue(false);
      await expect(service.getMediaUrl("stranger", mockStory.id)).rejects.toThrow();
      expect(presignGetMock).not.toHaveBeenCalled();
    });

    it("restricts archived media to its owner", async () => {
      findByIdMock.mockResolvedValue({ ...mockStory, archivedAt: new Date() });
      await expect(service.getMediaUrl("friend-1", mockStory.id)).rejects.toThrow();
      expect(presignGetMock).not.toHaveBeenCalled();
    });
  });

  describe("story detail access", () => {
    it("returns an archived story to its owner", async () => {
      findActiveByIdMock.mockResolvedValue(null);
      findByIdMock.mockResolvedValue({ ...mockStory, archivedAt: new Date() });

      await expect(service.getStoryById("user-owner-1", mockStory.id)).resolves.toMatchObject({
        id: mockStory.id,
      });
    });

    it("keeps an archived story hidden from other viewers", async () => {
      findActiveByIdMock.mockResolvedValue(null);
      findByIdMock.mockResolvedValue({ ...mockStory, archivedAt: new Date() });

      await expect(service.getStoryById("friend-1", mockStory.id)).rejects.toMatchObject({
        code: "STORY_NOT_FOUND",
      });
    });

    it("keeps an expired, unarchived story hidden from its owner", async () => {
      findActiveByIdMock.mockResolvedValue(null);
      findByIdMock.mockResolvedValue({ ...mockStory, archivedAt: null });

      await expect(service.getStoryById("user-owner-1", mockStory.id)).rejects.toMatchObject({
        code: "STORY_NOT_FOUND",
      });
    });
  });

  describe("createStory", () => {
    it("creates an image story and invalidates cache for friends", async () => {
      const dto: CreateStoryDto = {
        kind: "IMAGE",
        objectKey: "stories/user-owner-1/photo.jpg",
        caption: "A sunny day",
      };

      const result = await service.createStory("user-owner-1", dto);

      expect(headObjectMock).toHaveBeenCalledWith("stories/user-owner-1/photo.jpg");
      expect(createStoryMock).toHaveBeenCalled();
      expect(deleteManyBestEffortMock).toHaveBeenCalledWith([
        "stories:feed:user-owner-1",
        "stories:feed:friend-1",
        "stories:feed:friend-2",
      ]);
      expect(result.id).toBe("story-id-new");
    });

    it("rejects an invalid excluded audience instead of silently widening visibility", async () => {
      await expect(
        service.createStory("user-owner-1", {
          kind: "TEXT",
          caption: "private",
          audienceMode: "EXCLUDE",
          audienceUserIds: ["not-a-friend"],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(createStoryMock).not.toHaveBeenCalled();
    });

    it("rejects a selected audience without any friends", async () => {
      await expect(
        service.createStory("user-owner-1", {
          kind: "TEXT",
          caption: "private",
          audienceMode: "CUSTOM",
          audienceUserIds: [],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(createStoryMock).not.toHaveBeenCalled();
    });

    it("creates a custom audience story and invalidates cache only for that audience", async () => {
      const dto: CreateStoryDto = {
        kind: "TEXT",
        caption: "Close friends only",
        background: "#000",
        audienceMode: "CUSTOM",
        audienceUserIds: ["friend-1"],
      };

      await service.createStory("user-owner-1", dto);

      expect(createStoryMock).toHaveBeenCalledWith(
        expect.objectContaining({ audienceMode: "CUSTOM" }),
        ["friend-1"],
      );
      expect(deleteManyBestEffortMock).toHaveBeenCalledWith([
        "stories:feed:user-owner-1",
        "stories:feed:friend-1",
      ]);
    });

    it("rejects media above the 25 MiB cap before creating the story", async () => {
      headObjectMock.mockResolvedValueOnce({
        contentLength: 25 * 1024 * 1024 + 1,
        contentType: "video/mp4",
      });

      await expect(
        service.createStory("user-owner-1", {
          kind: "VIDEO",
          objectKey: "stories/user-owner-1/clip.mp4",
        }),
      ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", params: { maxMb: "25" } });
      expect(createStoryMock).not.toHaveBeenCalled();
    });
  });

  describe("measureLegacyMedia", () => {
    it("records zero size for missing legacy objects instead of blocking", async () => {
      const findUnmeasuredMock = vi.fn().mockResolvedValue([
        { id: "s1", objectKey: "stories/u/gone.jpg" },
        { id: "s2", objectKey: "stories/u/exists.jpg" },
      ]);
      const setMediaSizesMock = vi.fn().mockResolvedValue(undefined);
      headObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ contentLength: 500, contentType: "image/jpeg" });

      const repo = {
        findUnmeasuredMedia: findUnmeasuredMock,
        setMediaSizes: setMediaSizesMock,
      };
      const svc = new StoryService(
        repo as never,
        {} as never,
        storageMock,
        conversationServiceMock,
        messageServiceMock,
        realtimeServiceMock,
      );

      await (
        svc as unknown as { measureLegacyMedia(id: string): Promise<void> }
      ).measureLegacyMedia("user-1");

      expect(setMediaSizesMock).toHaveBeenCalledTimes(1);
      expect(setMediaSizesMock).toHaveBeenCalledWith([
        { id: "s1", sizeBytes: 0 },
        { id: "s2", sizeBytes: 500 },
      ]);
    });

    it("batches head requests instead of awaiting them one by one", async () => {
      const findUnmeasuredMock = vi
        .fn()
        .mockResolvedValue(
          Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, objectKey: `stories/u/${i}.jpg` })),
        );
      let resolveAll: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        resolveAll = resolve;
      });
      headObjectMock.mockImplementation(() => gate.then(() => ({ contentLength: 10 })));
      const setMediaSizesMock = vi.fn().mockResolvedValue(undefined);
      const repo = {
        findUnmeasuredMedia: findUnmeasuredMock,
        setMediaSizes: setMediaSizesMock,
      };
      const svc = new StoryService(
        repo as never,
        {} as never,
        storageMock,
        conversationServiceMock,
        messageServiceMock,
        realtimeServiceMock,
      );

      const measuring = (
        svc as unknown as { measureLegacyMedia(id: string): Promise<void> }
      ).measureLegacyMedia("user-1");

      await Promise.resolve();
      expect(headObjectMock).toHaveBeenCalledTimes(5);
      expect(setMediaSizesMock).not.toHaveBeenCalled();

      resolveAll?.();
      await measuring;
      expect(setMediaSizesMock).toHaveBeenCalledTimes(1);
    });

    it("leaves a story unmeasured for retry when its HEAD request rejects", async () => {
      const findUnmeasuredMock = vi.fn().mockResolvedValue([
        { id: "s-ok", objectKey: "stories/u/ok.jpg" },
        { id: "s-fail", objectKey: "stories/u/fail.jpg" },
      ]);
      const setMediaSizesMock = vi.fn().mockResolvedValue(undefined);
      headObjectMock
        .mockResolvedValueOnce({ contentLength: 750, contentType: "image/jpeg" })
        .mockRejectedValueOnce(new Error("s3 down"));

      const repo = {
        findUnmeasuredMedia: findUnmeasuredMock,
        setMediaSizes: setMediaSizesMock,
      };
      const svc = new StoryService(
        repo as never,
        {} as never,
        storageMock,
        conversationServiceMock,
        messageServiceMock,
        realtimeServiceMock,
      );

      await (
        svc as unknown as { measureLegacyMedia(id: string): Promise<void> }
      ).measureLegacyMedia("user-1");

      // Only the successful HEAD is persisted; the rejected one stays NULL so
      // the next sweep retries it instead of recording a bogus zero.
      expect(setMediaSizesMock).toHaveBeenCalledTimes(1);
      expect(setMediaSizesMock).toHaveBeenCalledWith([{ id: "s-ok", sizeBytes: 750 }]);
    });
  });

  describe("getStorageUsage", () => {
    it("returns usage and limit after measuring legacy media", async () => {
      const getStorageUsageMock = vi.fn().mockResolvedValue(12345);
      const findUnmeasuredMock = vi.fn().mockResolvedValue([]);
      const setMediaSizeMock = vi.fn().mockResolvedValue(undefined);

      const repo = {
        findUnmeasuredMedia: findUnmeasuredMock,
        setMediaSize: setMediaSizeMock,
        getStorageUsage: getStorageUsageMock,
      };
      const svc = new StoryService(
        repo as never,
        {} as never,
        storageMock,
        conversationServiceMock,
        messageServiceMock,
        realtimeServiceMock,
      );

      const result = await svc.getStorageUsage("user-1");

      expect(result.usedBytes).toBe(12345);
      expect(result.limitBytes).toBe(512 * 1024 * 1024);
    });
  });

  describe("reactStory and likeStory", () => {
    it("throws STORY_INTERACTIONS_DISABLED when reactions are turned off for reactStory", async () => {
      findActiveByIdMock.mockResolvedValueOnce({
        ...mockStory,
        allowReactions: false,
      });

      await expect(service.reactStory("friend-1", mockStory.id, "❤️")).rejects.toMatchObject({
        code: "STORY_INTERACTIONS_DISABLED",
      });
    });

    it("throws STORY_INTERACTIONS_DISABLED when reactions are turned off for likeStory", async () => {
      findActiveByIdMock.mockResolvedValueOnce({
        ...mockStory,
        allowReactions: false,
      });

      await expect(service.likeStory("friend-1", mockStory.id)).rejects.toMatchObject({
        code: "STORY_INTERACTIONS_DISABLED",
      });
    });

    it("adds silent like without sending direct message", async () => {
      const now = new Date();
      addReactionWithViewMock.mockResolvedValueOnce({
        reaction: {
          storyId: mockStory.id,
          userId: "friend-1",
          emoji: "❤️",
          kind: "LIKE",
          createdAt: now,
          updatedAt: now,
        },
        isNew: true,
      });

      const result = await service.likeStory("friend-1", mockStory.id);

      expect(addReactionWithViewMock).toHaveBeenCalledWith(
        mockStory.id,
        "friend-1",
        "❤️",
        "LIKE",
        false,
      );
      expect(sendMessageMock).not.toHaveBeenCalled();
      expect(result.kind).toBe("LIKE");
    });
  });

  describe("viewStory and privacy receipts", () => {
    it("marks as anonymous view when user has disabled viewed receipts", async () => {
      getUserStorySettingsMock.mockResolvedValueOnce({
        userId: "friend-1",
        viewedReceiptsEnabled: false,
        archiveEnabled: true,
        archiveDurationSecs: null,
      });

      await service.viewStory("friend-1", mockStory.id);

      expect(markAsViewedMock).toHaveBeenCalledWith(mockStory.id, "friend-1", true);
    });

    it("marks as non-anonymous view when user has viewed receipts enabled", async () => {
      getUserStorySettingsMock.mockResolvedValueOnce({
        userId: "friend-1",
        viewedReceiptsEnabled: true,
        archiveEnabled: true,
        archiveDurationSecs: null,
      });

      await service.viewStory("friend-1", mockStory.id);

      expect(markAsViewedMock).toHaveBeenCalledWith(mockStory.id, "friend-1", false);
    });
  });

  describe("replyStory", () => {
    it("throws STORY_INTERACTIONS_DISABLED when replies are turned off", async () => {
      findActiveByIdMock.mockResolvedValueOnce({
        ...mockStory,
        allowReplies: false,
      });

      await expect(
        service.replyStory("friend-1", mockStory.id, { body: "Hello" }),
      ).rejects.toMatchObject({
        code: "STORY_INTERACTIONS_DISABLED",
      });
    });

    it("sends reply and marks story as viewed", async () => {
      const result = await service.replyStory("friend-1", mockStory.id, { body: "Hello" });

      expect(markAsViewedMock).toHaveBeenCalledWith(mockStory.id, "friend-1", false);
      expect(sendMessageMock).toHaveBeenCalled();
      expect(result.id).toBe("msg-1");
    });
  });

  describe("settings", () => {
    it("retrieves and updates user story settings", async () => {
      const settings = await service.getStorySettings("user-1");
      expect(settings.viewedReceiptsEnabled).toBe(true);

      const updated = await service.updateStorySettings("user-1", {
        viewedReceiptsEnabled: false,
      });
      expect(upsertUserStorySettingsMock).toHaveBeenCalledWith("user-1", {
        viewedReceiptsEnabled: false,
      });
      expect(updated.viewedReceiptsEnabled).toBe(false);
    });
  });
});
