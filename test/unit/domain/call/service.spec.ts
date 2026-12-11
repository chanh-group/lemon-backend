import { relationshipRepositoryFixture, directAccessFixture } from "../friend/fixtures.js";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { CallService } from "../../../../src/domain/call/service.js";
import type { CallRepository } from "../../../../src/domain/call/repository.js";
import type {
  ConversationRepository,
  ConversationWithPartner,
} from "../../../../src/domain/conversation/repository.js";
import type { CacheStore } from "../../../../src/utils/cache/store.js";
import { activeCallUserKey } from "../../../../src/utils/cache/keys.js";
import {
  CALL_ACTIVE_LOCK_TTL_SECONDS,
  CALL_RING_DISCONNECT_GRACE_MS,
} from "../../../../src/domain/call/constants.js";
import type { RealtimeService } from "../../../../src/domain/realtime/service.js";
import type { UserService } from "../../../../src/domain/user/service.js";
import type { CallWithUsers } from "../../../../src/domain/call/types.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";

describe("CallService", () => {
  let service: CallService;

  let createCallMock: Mock;
  let findByIdMock: Mock;
  let findActiveCallForUserMock: Mock;
  let updateStatusMock: Mock;
  let findCallsByConversationMock: Mock;
  let findCallsByUserMock: Mock;
  let cleanupStaleCallsMock: Mock;
  let isHiddenForUserMock: Mock;
  let hideHistoryForUserMock: Mock;
  let hideAllHistoryForUserMock: Mock;

  let convFindByIdMock: Mock;
  let convExistsByIdMock: Mock;

  let cacheGetRawMock: Mock;
  let cacheSetRawMock: Mock;
  let cacheExtendLockMock: Mock;
  let cacheTryAcquireLockMock: Mock;
  let cacheReleaseLockMock: Mock;
  let cacheDeleteMock: Mock;

  let joinCallMock: Mock;
  let leaveCallMock: Mock;
  let emitCallIncomingMock: Mock;
  let emitCallAcceptedMock: Mock;
  let emitCallRejectedMock: Mock;
  let emitCallCancelledMock: Mock;
  let emitCallMissedMock: Mock;
  let emitCallEndedMock: Mock;
  let emitCallHistoryUpdatedMock: Mock;
  let emitPrivateCallHistoryUpdatedMock: Mock;
  let emitCallTimelineUpdatedMock: Mock;
  let emitCallUserDisconnectedMock: Mock;
  let emitCallUserReconnectedMock: Mock;

  let userFindByIdMock: Mock;

  const callerId = "0193a2b1-0000-7000-8000-000000000001";
  const calleeId = "0193a2b1-0000-7000-8000-000000000002";
  const convId = "0193a2b1-0000-7000-8000-000000000010";
  const callId = "0193a2b1-0000-7000-8000-000000000020";

  const mockCall: CallWithUsers = {
    id: callId,
    conversationId: convId,
    callerId,
    calleeId,
    media: "VIDEO",
    status: "INITIATED",
    startedAt: new Date("2026-11-20T10:00:00Z"),
    answeredAt: null,
    endedAt: null,
    endReason: null,
    durationSecs: 0,
    caller: {
      id: callerId,
      username: "caller_user",
      fullName: "Caller User",
      avatarUrl: null,
    },
    callee: {
      id: calleeId,
      username: "callee_user",
      fullName: "Callee User",
      avatarUrl: null,
    },
  };

  const mockConv: ConversationWithPartner = {
    id: convId,
    kind: "DIRECT",
    directKey: `${callerId}:${calleeId}`,
    createdAt: new Date(),
    lastMessageAt: null,
    lastMessagePreview: null,
    partner: {
      id: calleeId,
      username: "callee_user",
      fullName: "Callee User",
      avatarUrl: null,
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();

    createCallMock = vi
      .fn()
      .mockImplementation((input: { id?: string }) =>
        Promise.resolve({ ...mockCall, id: input?.id ?? callId }),
      );
    findByIdMock = vi.fn().mockResolvedValue(mockCall);
    findActiveCallForUserMock = vi.fn().mockResolvedValue(null);
    updateStatusMock = vi.fn().mockResolvedValue({
      ...mockCall,
      status: "ACCEPTED",
      answeredAt: new Date(),
    });
    findCallsByConversationMock = vi.fn().mockResolvedValue({ items: [mockCall], hasMore: false });
    findCallsByUserMock = vi.fn().mockResolvedValue({ items: [mockCall], hasMore: false });
    cleanupStaleCallsMock = vi.fn().mockResolvedValue([]);
    isHiddenForUserMock = vi.fn().mockResolvedValue(false);
    hideHistoryForUserMock = vi.fn().mockResolvedValue(undefined);
    hideAllHistoryForUserMock = vi.fn().mockResolvedValue(undefined);

    const callRepo = {
      createCall: createCallMock,
      findById: findByIdMock,
      findActiveCallForUser: findActiveCallForUserMock,
      updateStatus: updateStatusMock,
      findCallsByConversation: findCallsByConversationMock,
      findCallsByUser: findCallsByUserMock,
      cleanupStaleCalls: cleanupStaleCallsMock,
      isHiddenForUser: isHiddenForUserMock,
      hideHistoryForUser: hideHistoryForUserMock,
      hideAllHistoryForUser: hideAllHistoryForUserMock,
    } as unknown as CallRepository;

    convFindByIdMock = vi.fn().mockResolvedValue(mockConv);
    convExistsByIdMock = vi.fn().mockResolvedValue(true);

    const convRepo = {
      findById: convFindByIdMock,
      existsById: convExistsByIdMock,
    } as unknown as ConversationRepository;

    cacheGetRawMock = vi.fn().mockResolvedValue(null);
    cacheSetRawMock = vi.fn().mockResolvedValue(undefined);
    cacheExtendLockMock = vi.fn().mockResolvedValue(true);
    cacheTryAcquireLockMock = vi.fn().mockResolvedValue(true);
    cacheReleaseLockMock = vi.fn().mockResolvedValue(undefined);
    cacheDeleteMock = vi.fn().mockResolvedValue(undefined);

    const cache = {
      getRaw: cacheGetRawMock,
      setRaw: cacheSetRawMock,
      extendLock: cacheExtendLockMock,
      tryAcquireLock: cacheTryAcquireLockMock,
      releaseLock: cacheReleaseLockMock,
      delete: cacheDeleteMock,
    } as unknown as CacheStore;

    joinCallMock = vi.fn();
    leaveCallMock = vi.fn();
    emitCallIncomingMock = vi.fn();
    emitCallAcceptedMock = vi.fn();
    emitCallRejectedMock = vi.fn();
    emitCallCancelledMock = vi.fn();
    emitCallMissedMock = vi.fn();
    emitCallEndedMock = vi.fn();
    emitCallHistoryUpdatedMock = vi.fn();
    emitPrivateCallHistoryUpdatedMock = vi.fn();
    emitCallTimelineUpdatedMock = vi.fn();
    emitCallUserDisconnectedMock = vi.fn();
    emitCallUserReconnectedMock = vi.fn();

    const realtimeService = {
      joinCall: joinCallMock,
      leaveCall: leaveCallMock,
      emitCallIncoming: emitCallIncomingMock,
      emitCallAccepted: emitCallAcceptedMock,
      emitCallRejected: emitCallRejectedMock,
      emitCallCancelled: emitCallCancelledMock,
      emitCallMissed: emitCallMissedMock,
      emitCallEnded: emitCallEndedMock,
      emitCallHistoryUpdated: emitCallHistoryUpdatedMock,
      emitPrivateCallHistoryUpdated: emitPrivateCallHistoryUpdatedMock,
      emitCallTimelineUpdated: emitCallTimelineUpdatedMock,
      emitCallUserDisconnected: emitCallUserDisconnectedMock,
      emitCallUserReconnected: emitCallUserReconnectedMock,
    } as unknown as RealtimeService;

    userFindByIdMock = vi.fn().mockResolvedValue({
      id: callerId,
      username: "caller_user",
      fullName: "Caller User",
      avatarUrl: null,
    });

    const userService = {
      findSummaryById: userFindByIdMock,
    } as unknown as UserService;

    service = new CallService(
      callRepo,
      convRepo,
      cache,
      realtimeService,
      relationshipRepositoryFixture(),
      directAccessFixture(),
      userService,
    );
  });

  afterEach(() => {
    service.onApplicationShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("LiveKit tokens & room lifecycle", () => {
    it("creates LiveKit token with serverUrl, room, and jwt token", async () => {
      const details = await service.createLiveKitToken(callerId, callId, "Caller User");
      const payload = details.token.split(".")[1];
      if (!payload) throw new Error("LiveKit token is missing its payload");
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        exp: number;
        nbf: number;
      };

      expect(details.serverUrl).toBeDefined();
      expect(details.room).toBe(callId);
      expect(details.token).toBeDefined();
      expect(typeof details.token).toBe("string");
      expect(claims.exp - claims.nbf).toBe(60);
    });

    it("throws CALL_NOT_FOUND when getting token for nonexistent call", async () => {
      findByIdMock.mockResolvedValueOnce(null);

      await expect(service.getCallToken(callerId, callId)).rejects.toThrow(
        new BusinessError("CALL_NOT_FOUND"),
      );
    });

    it("throws CALL_UNAUTHORIZED_PARTICIPANT when non-participant gets token", async () => {
      await expect(
        service.getCallToken("0193a2b1-0000-7000-8000-999999999999", callId),
      ).rejects.toThrow(new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"));
    });

    it("throws CALL_INVALID_STATE when call has completed", async () => {
      findByIdMock.mockResolvedValueOnce({
        ...mockCall,
        status: "COMPLETED",
      });

      await expect(service.getCallToken(callerId, callId)).rejects.toThrow(
        new BusinessError("CALL_INVALID_STATE"),
      );
    });

    it("successfully returns LiveKit token for valid participant", async () => {
      const details = await service.getCallToken(callerId, callId);

      expect(details.serverUrl).toBeDefined();
      expect(details.room).toBe(callId);
      expect(details.token).toBeDefined();
    });

    it("handles deleteLiveKitRoom gracefully even on error", async () => {
      await expect(service.deleteLiveKitRoom(callId)).resolves.not.toThrow();
    });
  });

  describe("initiateCall", () => {
    it("throws CONVERSATION_NOT_FOUND when conversation does not exist", async () => {
      convFindByIdMock.mockResolvedValueOnce(null);
      convExistsByIdMock.mockResolvedValueOnce(false);

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CONVERSATION_NOT_FOUND"));
    });

    it("throws NOT_PARTICIPANT when caller is not in conversation", async () => {
      convFindByIdMock.mockResolvedValueOnce(null);
      convExistsByIdMock.mockResolvedValueOnce(true);

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("NOT_PARTICIPANT"));
    });

    it("throws BAD_REQUEST when conversation is not DIRECT", async () => {
      convFindByIdMock.mockResolvedValueOnce({ ...mockConv, kind: "GROUP", partner: undefined });

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("BAD_REQUEST"));
    });

    it("throws CALL_CANNOT_CALL_SELF when caller is same as partner", async () => {
      convFindByIdMock.mockResolvedValueOnce({
        ...mockConv,
        partner: { id: callerId, username: "me", fullName: "Me", avatarUrl: null },
      });

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CALL_CANNOT_CALL_SELF"));
    });

    it("throws CALL_USER_BUSY when caller lock cannot be acquired", async () => {
      cacheTryAcquireLockMock.mockResolvedValueOnce(false);

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CALL_USER_BUSY"));
    });

    it.each([0, 1])(
      "releases potentially acquired locks when acquisition %i rejects",
      async (index) => {
        const error = new Error("acquire failed");
        if (index === 1) cacheTryAcquireLockMock.mockResolvedValueOnce(true);
        cacheTryAcquireLockMock.mockRejectedValueOnce(error);
        cacheReleaseLockMock.mockRejectedValueOnce(new Error("release failed"));

        await expect(
          service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
        ).rejects.toBe(error);

        const token = cacheTryAcquireLockMock.mock.calls[0]![1];
        expect(cacheReleaseLockMock).toHaveBeenCalledTimes(index + 1);
        expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), token);
        if (index === 1)
          expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), token);
        expect(createCallMock).not.toHaveBeenCalled();
      },
    );

    it.each(["caller", "callee", "group"])(
      "releases both locks and preserves the %s busy check error",
      async (source) => {
        const error = new Error("busy check failed");
        if (source === "caller") findActiveCallForUserMock.mockRejectedValueOnce(error);
        if (source === "callee")
          findActiveCallForUserMock.mockResolvedValueOnce(null).mockRejectedValueOnce(error);
        const groupCheck = vi
          .fn()
          .mockImplementation(() =>
            source === "group" ? Promise.reject(error) : Promise.resolve(false),
          );
        (service as unknown as { groupCalls: unknown }).groupCalls = { hasBusyUsers: groupCheck };
        cacheReleaseLockMock.mockRejectedValueOnce(new Error("release failed"));

        await expect(
          service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
        ).rejects.toBe(error);

        const token = cacheTryAcquireLockMock.mock.calls[0]![1];
        expect(findActiveCallForUserMock).toHaveBeenCalledTimes(2);
        expect(groupCheck).toHaveBeenCalledWith([callerId, calleeId]);
        expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
        expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), token);
        expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), token);
        expect(createCallMock).not.toHaveBeenCalled();
      },
    );

    it("throws CALL_USER_BUSY and releases caller lock when callee is busy", async () => {
      cacheTryAcquireLockMock
        .mockResolvedValueOnce(true) // caller locked
        .mockResolvedValueOnce(false); // callee busy

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CALL_USER_BUSY"));

      expect(cacheReleaseLockMock).toHaveBeenCalled();
    });

    it("throws CALL_USER_BUSY and releases locks when caller has active call in DB", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce(mockCall); // caller active in DB

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CALL_USER_BUSY"));

      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
    });

    it("throws CALL_USER_BUSY and releases locks when callee has active call in DB", async () => {
      findActiveCallForUserMock
        .mockResolvedValueOnce(null) // caller clean
        .mockResolvedValueOnce(mockCall); // callee active in DB

      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toThrow(new BusinessError("CALL_USER_BUSY"));

      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
    });

    it("successfully initiates call and emits call:incoming with late-offer flow", async () => {
      const createTokenSpy = vi.spyOn(service, "createLiveKitToken");
      const result = await service.initiateCall(callerId, {
        conversationId: convId,
        media: "VIDEO",
      });

      expect(createCallMock).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: convId,
          callerId,
          calleeId,
          media: "VIDEO",
          status: "RINGING",
          id: expect.any(String),
        }),
      );
      expect(joinCallMock).toHaveBeenCalledWith([callerId, calleeId], result.id);
      expect(emitCallIncomingMock).toHaveBeenCalledWith(
        calleeId,
        expect.objectContaining({
          callId: result.id,
          conversationId: convId,
          media: "VIDEO",
        }),
      );
      expect(result.id).toBeDefined();
      expect(result).not.toHaveProperty("livekit");
      expect(createTokenSpy).not.toHaveBeenCalled();
    });
  });

  describe("acceptCall", () => {
    it("throws CALL_NOT_FOUND when call does not exist", async () => {
      findByIdMock.mockResolvedValueOnce(null);

      await expect(service.acceptCall(calleeId, callId)).rejects.toThrow(
        new BusinessError("CALL_NOT_FOUND"),
      );
    });

    it("throws CALL_UNAUTHORIZED_PARTICIPANT when caller attempts to accept", async () => {
      await expect(service.acceptCall(callerId, callId)).rejects.toThrow(
        new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
      );
    });

    it("throws CALL_INVALID_STATE when atomic update fails", async () => {
      updateStatusMock.mockResolvedValueOnce(null);

      await expect(service.acceptCall(calleeId, callId)).rejects.toThrow(
        new BusinessError("CALL_INVALID_STATE"),
      );
    });

    it("successfully accepts call, extends active locks, emits call:accepted, and returns ice servers", async () => {
      const result = await service.acceptCall(calleeId, callId);

      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ status: "ACCEPTED" }),
      );
      expect(cacheExtendLockMock).toHaveBeenCalledTimes(2);
      expect(cacheExtendLockMock).toHaveBeenCalledWith(
        activeCallUserKey(callerId),
        callId,
        CALL_ACTIVE_LOCK_TTL_SECONDS,
      );
      expect(cacheExtendLockMock).toHaveBeenCalledWith(
        activeCallUserKey(calleeId),
        callId,
        CALL_ACTIVE_LOCK_TTL_SECONDS,
      );
      expect(emitCallAcceptedMock).toHaveBeenCalledWith(
        callId,
        expect.objectContaining({
          callId,
          acceptedBy: calleeId,
        }),
      );
      expect(result.status).toBe("ACCEPTED");
      expect(result.livekit).toBeDefined();
      expect(result.livekit.room).toBe(callId);
    });

    it("does not overwrite a newer owner when accept resumes after end", async () => {
      const locks = new Map([
        [activeCallUserKey(callerId), callId],
        [activeCallUserKey(calleeId), callId],
      ]);
      let resume!: () => void;
      let started!: () => void;
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      cacheExtendLockMock.mockImplementation(async (key: string, owner: string) => {
        started();
        await paused;
        return locks.get(key) === owner;
      });
      cacheReleaseLockMock.mockImplementation(async (key: string, owner: string) => {
        if (locks.get(key) === owner) locks.delete(key);
      });
      const accepted = { ...mockCall, status: "ACCEPTED", answeredAt: new Date() };
      updateStatusMock
        .mockResolvedValueOnce(accepted)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...accepted, status: "COMPLETED" });
      const accepting = service.acceptCall(calleeId, callId);
      await entered;
      await service.endCall(callerId, callId);
      locks.set(activeCallUserKey(callerId), "new-owner");
      resume();
      await accepting;
      expect(locks.get(activeCallUserKey(callerId))).toBe("new-owner");
    });

    it("keeps acceptance best effort when lock extension fails", async () => {
      cacheExtendLockMock.mockRejectedValue(new Error("redis unavailable"));
      await expect(service.acceptCall(calleeId, callId)).resolves.toMatchObject({
        status: "ACCEPTED",
      });
    });

    it("preserves ringing timeout if updateStatus fails", async () => {
      const initResult = await service.initiateCall(callerId, {
        conversationId: convId,
        media: "VIDEO",
      });
      findByIdMock.mockResolvedValueOnce({
        ...mockCall,
        id: initResult.id,
      });
      updateStatusMock.mockResolvedValueOnce(null);

      await expect(service.acceptCall(calleeId, initResult.id)).rejects.toThrow(
        new BusinessError("CALL_INVALID_STATE"),
      );

      // Verify that after 45s, the preserved ringing timeout fires
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        id: initResult.id,
        status: "MISSED",
        endedAt: new Date(),
        endReason: "MISSED_TIMEOUT",
      });

      await vi.advanceTimersByTimeAsync(45_000);
      expect(emitCallMissedMock).toHaveBeenCalledWith(
        calleeId,
        expect.objectContaining({ callId: initResult.id }),
      );
    });
  });

  describe("rejectCall", () => {
    it("throws CALL_UNAUTHORIZED_PARTICIPANT when caller tries to reject", async () => {
      await expect(service.rejectCall(callerId, callId)).rejects.toThrow(
        new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
      );
    });

    it("successfully rejects call, releases active locks, and emits call:rejected", async () => {
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "REJECTED",
        endedAt: new Date(),
        endReason: "BUSY",
      });

      const result = await service.rejectCall(calleeId, callId, "BUSY");

      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallRejectedMock).toHaveBeenCalledWith(
        callerId,
        expect.objectContaining({
          callId,
          rejectedBy: calleeId,
          reason: "BUSY",
        }),
      );
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
      expect(result.status).toBe("REJECTED");
    });
  });

  describe("cancelCall", () => {
    it("throws CALL_UNAUTHORIZED_PARTICIPANT when callee tries to cancel", async () => {
      await expect(service.cancelCall(calleeId, callId)).rejects.toThrow(
        new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
      );
    });

    it("successfully cancels call, releases locks, and emits call:cancelled", async () => {
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "CANCELLED",
        endedAt: new Date(),
        endReason: "CANCELLED",
      });

      const result = await service.cancelCall(callerId, callId);

      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallCancelledMock).toHaveBeenCalledWith(
        calleeId,
        expect.objectContaining({
          callId,
          cancelledBy: callerId,
        }),
      );
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
      expect(result.status).toBe("CANCELLED");
    });
  });

  describe("endCall", () => {
    it("throws CALL_UNAUTHORIZED_PARTICIPANT when stranger tries to end call", async () => {
      await expect(service.endCall("stranger-id", callId)).rejects.toThrow(
        new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
      );
    });

    it("successfully ends call from caller or callee, emitting call:ended", async () => {
      updateStatusMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
        ...mockCall,
        status: "COMPLETED",
        answeredAt: new Date(),
        endedAt: new Date(),
        endReason: "NORMAL",
        durationSecs: 42,
      });

      const result = await service.endCall(callerId, callId, "NORMAL");

      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallEndedMock).toHaveBeenCalledWith(
        callId,
        callerId,
        calleeId,
        expect.objectContaining({
          callId,
          endedBy: callerId,
          reason: "NORMAL",
          durationSecs: 42,
        }),
      );
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
      expect(result.status).toBe("COMPLETED");
      expect(emitCallHistoryUpdatedMock).toHaveBeenCalledWith(callId, callerId, calleeId);
      expect(emitCallTimelineUpdatedMock).toHaveBeenCalledWith(convId, callId, callerId, calleeId);
    });

    it("records a caller hangup before answer as CANCELLED", async () => {
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "CANCELLED",
        endedAt: new Date(),
        endReason: "CANCELLED",
      });
      const result = await service.endCall(callerId, callId);
      expect(result.status).toBe("CANCELLED");
      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ status: "CANCELLED" }),
      );
    });

    it("records a callee hangup before answer as REJECTED", async () => {
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "REJECTED",
        endedAt: new Date(),
        endReason: "USER_DECLINED",
      });
      const result = await service.endCall(calleeId, callId);
      expect(result.status).toBe("REJECTED");
    });

    it("returns snapshot without side-effects when call is already in terminal state", async () => {
      // updateStatus returns null — call already COMPLETED/REJECTED/etc
      updateStatusMock.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      const result = await service.endCall(callerId, callId);

      expect(cacheReleaseLockMock).not.toHaveBeenCalled();
      expect(emitCallEndedMock).not.toHaveBeenCalled();
      expect(leaveCallMock).not.toHaveBeenCalled();
      // Still returns current snapshot to caller
      expect(result.id).toBe(callId);
    });
  });

  describe("handleRingingTimeout (45s missed call)", () => {
    it("waits for both locks to be released before notifying clients", async () => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      updateStatusMock.mockResolvedValueOnce({ ...mockCall, status: "MISSED" });
      const started = new Promise<void>((resolve) => {
        cacheReleaseLockMock.mockImplementationOnce(() => {
          resolve();
          return pending;
        });
      });
      const completion = service.handleRingingTimeout(callId);
      await started;
      expect(emitCallEndedMock).not.toHaveBeenCalled();
      expect(emitCallMissedMock).not.toHaveBeenCalled();
      expect(emitCallHistoryUpdatedMock).not.toHaveBeenCalled();
      release();
      await completion;
      expect(emitCallEndedMock).toHaveBeenCalled();
      expect(emitCallMissedMock).toHaveBeenCalled();
    });

    it("logs timer failures without an unhandled rejection", async () => {
      const log = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
      const initiated = await service.initiateCall(callerId, {
        conversationId: convId,
        media: "VIDEO",
      });
      const failure = new Error("database unavailable");
      updateStatusMock.mockRejectedValueOnce(failure);

      await vi.advanceTimersByTimeAsync(45_000);

      expect(log).toHaveBeenCalledWith(`Failed to time out ringing call ${initiated.id}`, {
        err: failure,
      });
      log.mockRestore();
    });

    it("preserves the first failure while reporting later failures and completing teardown", async () => {
      const first = new Error("ended failed");
      const second = new Error("missed failed");
      const third = new Error("history failed");
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      const room = vi.spyOn(service, "deleteLiveKitRoom").mockResolvedValue();
      updateStatusMock.mockResolvedValueOnce({ ...mockCall, status: "MISSED" });
      emitCallEndedMock.mockImplementationOnce(() => {
        throw first;
      });
      emitCallMissedMock.mockImplementationOnce(() => {
        throw second;
      });
      emitCallHistoryUpdatedMock.mockImplementationOnce(() => {
        throw third;
      });

      await expect(service.handleRingingTimeout(callId)).rejects.toBe(first);
      expect(warn).toHaveBeenCalledWith("Additional call finalization failure", {
        callId,
        err: second,
      });
      expect(warn).toHaveBeenCalledWith("Additional call finalization failure", {
        callId,
        err: third,
      });
      expect(emitCallTimelineUpdatedMock).toHaveBeenCalled();
      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(leaveCallMock).toHaveBeenCalled();
      expect(room).toHaveBeenCalledWith(callId);
    });

    it("releases locks if a missed-call notification throws", async () => {
      updateStatusMock.mockResolvedValueOnce({ ...mockCall, status: "MISSED" });
      emitCallEndedMock.mockImplementationOnce(() => {
        throw new Error("socket failure");
      });

      await expect(service.handleRingingTimeout(callId)).rejects.toThrow("socket failure");
      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
    });

    it.each(["history", "timeline", "leave"])("cleans up after %s fails", async (step) => {
      const failure = new Error(`${step} failed`);
      const room = vi.spyOn(service, "deleteLiveKitRoom").mockResolvedValue();
      updateStatusMock.mockResolvedValueOnce({ ...mockCall, status: "MISSED" });
      const failing = {
        history: emitCallHistoryUpdatedMock,
        timeline: emitCallTimelineUpdatedMock,
        leave: leaveCallMock,
      }[step]!;
      failing.mockImplementationOnce(() => {
        throw failure;
      });

      await expect(service.handleRingingTimeout(callId)).rejects.toBe(failure);
      expect(emitCallHistoryUpdatedMock).toHaveBeenCalled();
      expect(emitCallTimelineUpdatedMock).toHaveBeenCalled();
      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(leaveCallMock).toHaveBeenCalled();
      expect(room).toHaveBeenCalledWith(callId);
    });

    it("logs lock failures and still releases the other lock and room", async () => {
      const failure = new Error("cache failed");
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      const room = vi.spyOn(service, "deleteLiveKitRoom").mockResolvedValue();
      updateStatusMock.mockResolvedValueOnce({ ...mockCall, status: "MISSED" });
      cacheReleaseLockMock.mockRejectedValueOnce(failure);

      await expect(service.handleRingingTimeout(callId)).resolves.toBeUndefined();
      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith("Failed to release call lock", { callId, err: failure });
      expect(leaveCallMock).toHaveBeenCalled();
      expect(room).toHaveBeenCalledWith(callId);
    });

    it("marks call as MISSED with MISSED_TIMEOUT, releases locks, and notifies both parties", async () => {
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "MISSED",
        endedAt: new Date(),
        endReason: "MISSED_TIMEOUT",
        durationSecs: 0,
      });

      await service.handleRingingTimeout(callId);

      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({
          status: "MISSED",
          endReason: "MISSED_TIMEOUT",
        }),
      );
      expect(cacheReleaseLockMock).toHaveBeenCalledTimes(2);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallEndedMock).toHaveBeenCalledWith(
        callId,
        callerId,
        calleeId,
        expect.objectContaining({ reason: "MISSED_TIMEOUT" }),
      );
      expect(emitCallMissedMock).toHaveBeenCalledWith(
        calleeId,
        expect.objectContaining({
          callId,
          callerId,
          reason: "MISSED_TIMEOUT",
        }),
      );
    });

    it("does nothing if call status was already updated before timeout fired", async () => {
      updateStatusMock.mockResolvedValueOnce(null);

      await service.handleRingingTimeout(callId);

      expect(emitCallEndedMock).not.toHaveBeenCalled();
      expect(emitCallMissedMock).not.toHaveBeenCalled();
    });
  });

  describe("handleUserDisconnect and handleUserReconnect", () => {
    it("emits call:user-disconnected and starts grace timer", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({
        ...mockCall,
        status: "ACCEPTED",
      });

      await service.handleUserDisconnect(callerId);

      expect(emitCallUserDisconnectedMock).toHaveBeenCalledWith(callId, {
        callId,
        userId: callerId,
      });
    });

    it("cancels disconnect grace timer and emits call:user-reconnected on reconnect", async () => {
      findActiveCallForUserMock.mockResolvedValue({
        ...mockCall,
        status: "ACCEPTED",
      });

      await service.handleUserDisconnect(callerId);
      await service.handleUserReconnect(callerId);

      expect(emitCallUserReconnectedMock).toHaveBeenCalledWith(callId, {
        callId,
        userId: callerId,
      });
    });

    it("rejoins call room before emitting call:user-reconnected so reconnected socket receives subsequent events", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({
        ...mockCall,
        status: "ACCEPTED",
      });

      await service.handleUserReconnect(callerId);

      // joinCall must be called before emitCallUserReconnected
      const joinOrder = joinCallMock.mock.invocationCallOrder[0];
      const reconnectedOrder = emitCallUserReconnectedMock.mock.invocationCallOrder[0];
      expect(joinCallMock).toHaveBeenCalledWith([callerId], callId);
      expect(joinOrder).toBeLessThan(reconnectedOrder);
    });

    it("cancels the ringing call when the caller does not reconnect during the grace period", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({ ...mockCall, status: "RINGING" });
      const cancelledCall = {
        ...mockCall,
        status: "CANCELLED" as const,
        endedAt: new Date(),
        endReason: "CANCELLED",
      };
      updateStatusMock.mockResolvedValueOnce(cancelledCall);
      const deleteLiveKitRoomMock = vi
        .spyOn(service, "deleteLiveKitRoom")
        .mockResolvedValue(undefined);

      await service.handleUserDisconnect(callerId);
      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(emitCallUserDisconnectedMock).not.toHaveBeenCalled();
      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ status: "CANCELLED", endReason: "CANCELLED" }),
      );
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallCancelledMock).toHaveBeenCalledWith(calleeId, {
        callId,
        cancelledBy: callerId,
      });
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
      expect(deleteLiveKitRoomMock).toHaveBeenCalledWith(callId);
    });

    it("keeps the call ringing when the caller reconnects within the grace period", async () => {
      findActiveCallForUserMock.mockResolvedValue({ ...mockCall, status: "RINGING" });

      await service.handleUserDisconnect(callerId);
      await service.handleUserReconnect(callerId);
      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(updateStatusMock).not.toHaveBeenCalled();
      expect(emitCallCancelledMock).not.toHaveBeenCalled();
      expect(leaveCallMock).not.toHaveBeenCalled();
      expect(joinCallMock).toHaveBeenCalledWith([callerId], callId);
    });

    it("ends the accepted call if the caller remains offline through the grace period", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({ ...mockCall, status: "RINGING" });
      findByIdMock
        .mockResolvedValueOnce({ ...mockCall, status: "ACCEPTED" })
        .mockResolvedValueOnce({ ...mockCall, status: "ACCEPTED" });
      const completedCall = {
        ...mockCall,
        status: "COMPLETED" as const,
        endedAt: new Date(),
        endReason: "DISCONNECTED_TIMEOUT",
      };
      updateStatusMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(completedCall);
      const deleteLiveKitRoomMock = vi
        .spyOn(service, "deleteLiveKitRoom")
        .mockResolvedValue(undefined);

      await service.handleUserDisconnect(callerId);
      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ status: "CANCELLED", endReason: "CANCELLED" }),
      );
      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["ACCEPTED"],
        expect.objectContaining({ status: "COMPLETED", endReason: "DISCONNECTED_TIMEOUT" }),
      );
      expect(emitCallCancelledMock).not.toHaveBeenCalled();
      expect(emitCallEndedMock).toHaveBeenCalledWith(
        callId,
        callerId,
        calleeId,
        expect.objectContaining({ reason: "DISCONNECTED_TIMEOUT" }),
      );
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
      expect(deleteLiveKitRoomMock).toHaveBeenCalledWith(callId);
    });

    it("misses the call with DISCONNECTED_TIMEOUT when the callee never reconnects during ringing", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({ ...mockCall, status: "RINGING" });
      updateStatusMock.mockResolvedValueOnce({
        ...mockCall,
        status: "MISSED",
        endedAt: new Date(),
        endReason: "DISCONNECTED_TIMEOUT",
        durationSecs: 0,
      });

      await service.handleUserDisconnect(calleeId);

      // Grace period runs before anything is emitted
      expect(emitCallUserDisconnectedMock).not.toHaveBeenCalled();
      expect(updateStatusMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ status: "MISSED", endReason: "DISCONNECTED_TIMEOUT" }),
      );
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(emitCallMissedMock).toHaveBeenCalledWith(
        callerId,
        expect.objectContaining({ callId, callerId, reason: "DISCONNECTED_TIMEOUT" }),
      );
      expect(emitCallEndedMock).toHaveBeenCalledWith(
        callId,
        callerId,
        calleeId,
        expect.objectContaining({ reason: "DISCONNECTED_TIMEOUT", durationSecs: 0 }),
      );
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
    });

    it("keeps the call ringing when the callee reconnects within the grace period", async () => {
      findActiveCallForUserMock.mockResolvedValue({ ...mockCall, status: "RINGING" });

      await service.handleUserDisconnect(calleeId);
      await service.handleUserReconnect(calleeId);

      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(updateStatusMock).not.toHaveBeenCalled();
      expect(emitCallMissedMock).not.toHaveBeenCalled();
      expect(emitCallEndedMock).not.toHaveBeenCalled();
      expect(leaveCallMock).not.toHaveBeenCalled();
      expect(emitCallUserReconnectedMock).not.toHaveBeenCalled();
      expect(joinCallMock).toHaveBeenCalledWith([calleeId], callId);
    });

    it("does not end the call when the callee answers before the grace period elapses", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce({ ...mockCall, status: "RINGING" });
      await service.handleUserDisconnect(calleeId);

      // Accept wins the race: the conditional update no longer matches
      updateStatusMock.mockResolvedValueOnce(null);

      await vi.advanceTimersByTimeAsync(CALL_RING_DISCONNECT_GRACE_MS);

      expect(updateStatusMock).toHaveBeenCalledWith(
        callId,
        ["INITIATED", "RINGING"],
        expect.objectContaining({ endReason: "DISCONNECTED_TIMEOUT" }),
      );
      expect(emitCallMissedMock).not.toHaveBeenCalled();
      expect(emitCallEndedMock).not.toHaveBeenCalled();
      expect(cacheReleaseLockMock).not.toHaveBeenCalled();
    });
  });

  describe("getActiveCall and getCallById", () => {
    it("returns active call when user is in active call", async () => {
      findActiveCallForUserMock.mockResolvedValueOnce(mockCall);

      const active = await service.getActiveCall(callerId);
      expect(active?.id).toBe(callId);
    });

    it("getCallById returns call for participant", async () => {
      const call = await service.getCallById(callerId, callId);
      expect(call.id).toBe(callId);
    });

    it("does not return a call hidden by this participant", async () => {
      isHiddenForUserMock.mockResolvedValue(true);
      await expect(service.getCallById(callerId, callId)).rejects.toThrow(
        new BusinessError("CALL_NOT_FOUND"),
      );
    });

    it("getCallById throws CALL_UNAUTHORIZED_PARTICIPANT for non-participant", async () => {
      await expect(service.getCallById("stranger", callId)).rejects.toThrow(
        new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
      );
    });
  });

  describe("hideCallHistory", () => {
    it("hides a finished call only for its participant and is safe to repeat", async () => {
      findByIdMock.mockResolvedValue({ ...mockCall, status: "COMPLETED" });
      hideHistoryForUserMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await service.hideCallHistory(callerId, callId, "this-tab");
      await service.hideCallHistory(callerId, callId);
      expect(hideHistoryForUserMock).toHaveBeenCalledTimes(2);
      expect(hideHistoryForUserMock).toHaveBeenCalledWith(callId, callerId);
      expect(emitPrivateCallHistoryUpdatedMock).toHaveBeenCalledExactlyOnceWith(
        callerId,
        callId,
        "this-tab",
      );
      expect(emitCallHistoryUpdatedMock).not.toHaveBeenCalled();
    });

    it("does not disclose another user's call", async () => {
      findByIdMock.mockResolvedValue({ ...mockCall, status: "COMPLETED" });
      await expect(service.hideCallHistory("stranger", callId)).rejects.toMatchObject({
        code: "CALL_NOT_FOUND",
      });
      expect(hideHistoryForUserMock).not.toHaveBeenCalled();
    });

    it("refuses to remove an active call from history", async () => {
      await expect(service.hideCallHistory(callerId, callId)).rejects.toMatchObject({
        code: "CALL_INVALID_STATE",
      });
      expect(hideHistoryForUserMock).not.toHaveBeenCalled();
    });
  });

  it("clears call history in one repository operation for the current user", async () => {
    hideAllHistoryForUserMock.mockResolvedValueOnce(true);
    await service.clearCallHistory(callerId);
    expect(hideAllHistoryForUserMock).toHaveBeenCalledExactlyOnceWith(callerId);
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(emitPrivateCallHistoryUpdatedMock).toHaveBeenCalledExactlyOnceWith(
      callerId,
      undefined,
      undefined,
    );
  });

  describe("listCalls", () => {
    it("lists calls by conversation", async () => {
      const page = await service.listCalls(callerId, { conversationId: convId, limit: 10 });
      expect(page.items).toHaveLength(1);
      expect(findCallsByConversationMock).toHaveBeenCalledWith(convId, callerId, 10, undefined);
    });

    it("lists calls by user when conversationId is not provided", async () => {
      const page = await service.listCalls(callerId, { limit: 10 });
      expect(page.items).toHaveLength(1);
      expect(findCallsByUserMock).toHaveBeenCalledWith(callerId, 10, undefined);
    });
  });

  describe("onApplicationBootstrap", () => {
    it("continues other stale calls while one is pending and another fails", async () => {
      const second = { ...mockCall, id: "second" };
      const third = { ...mockCall, id: "third" };
      cleanupStaleCallsMock.mockResolvedValueOnce([mockCall, second, third]);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const thirdDone = new Promise<void>((resolve) => {
        vi.spyOn(service, "deleteLiveKitRoom").mockImplementation(async (id) => {
          if (id === callId) await pending;
          if (id === "second") throw new Error("room failure");
          if (id === "third") resolve();
        });
      });
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      const completion = service.reconcileStaleCalls();
      await thirdDone;
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), "third");
      expect(emitCallHistoryUpdatedMock).toHaveBeenCalledWith("third", callerId, calleeId);
      release();
      await completion;
      expect(warn).toHaveBeenCalledWith("Failed to finalize stale call second", {
        err: expect.objectContaining({ message: "room failure" }),
      });
    });

    it("cleans up stale calls, releases their locks, and deletes their LiveKit room", async () => {
      const deleteLiveKitRoomMock = vi
        .spyOn(service, "deleteLiveKitRoom")
        .mockResolvedValue(undefined);
      const expiredCall: CallWithUsers = {
        ...mockCall,
        status: "COMPLETED",
        endReason: "MAX_DURATION",
      };
      cleanupStaleCallsMock.mockResolvedValueOnce([expiredCall]);

      await service.onApplicationBootstrap();

      expect(cleanupStaleCallsMock).toHaveBeenCalled();
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(callerId), callId);
      expect(cacheReleaseLockMock).toHaveBeenCalledWith(activeCallUserKey(calleeId), callId);
      expect(deleteLiveKitRoomMock).toHaveBeenCalledWith(callId);
      expect(emitCallEndedMock).toHaveBeenCalledWith(callId, callerId, calleeId, {
        callId,
        reason: "MAX_DURATION",
        durationSecs: expiredCall.durationSecs,
      });
      expect(leaveCallMock).toHaveBeenCalledWith([callerId, calleeId], callId);
    });

    it("handles bootstrap cleanup failure gracefully without throwing", async () => {
      cleanupStaleCallsMock.mockRejectedValueOnce(new Error("db error"));

      await expect(service.onApplicationBootstrap()).resolves.not.toThrow();
    });
  });
  it("keeps the busy response when releasing the caller lock fails", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const failure = new Error("Redis unavailable");
    cacheTryAcquireLockMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    cacheReleaseLockMock.mockRejectedValueOnce(failure);
    try {
      await expect(
        service.initiateCall(callerId, { conversationId: convId, media: "VIDEO" }),
      ).rejects.toMatchObject({ code: "CALL_USER_BUSY" });
      expect(warn).toHaveBeenCalledWith(
        "Failed to release caller lock",
        expect.objectContaining({ err: failure }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each([true, false])("observes disconnect cleanup failures, benign=%s", async (benign) => {
    const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    findActiveCallForUserMock.mockResolvedValueOnce({ ...mockCall, status: "ACCEPTED" });
    const failure = benign
      ? new BusinessError("CALL_INVALID_STATE")
      : new Error("database unavailable");
    vi.spyOn(service, "endCall").mockRejectedValueOnce(failure);
    try {
      await service.handleUserDisconnect(callerId);
      await vi.advanceTimersByTimeAsync(15_000);
      if (benign) {
        expect(debug).toHaveBeenCalledWith("Call already ended during disconnect cleanup", {
          callId,
        });
        expect(warn).not.toHaveBeenCalledWith("Failed to end disconnected call", expect.anything());
      } else {
        expect(warn).toHaveBeenCalledWith("Failed to end disconnected call", {
          callId,
          err: failure,
        });
      }
    } finally {
      debug.mockRestore();
      warn.mockRestore();
    }
  });
});
