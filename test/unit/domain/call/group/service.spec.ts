import { relationshipRepositoryFixture, directAccessFixture } from "../../friend/fixtures.js";
import { v7 as uuidv7 } from "uuid";
import { GroupCallService } from "../../../../../src/domain/call/group/service.js";
import { REALTIME_EVENTS } from "../../../../../src/domain/realtime/constants.js";
import { MemoryCacheService } from "../../../../../src/utils/cache/memory.js";
import { activeCallUserKey } from "../../../../../src/utils/cache/keys.js";
import { BusinessError } from "../../../../../src/utils/errors/business.js";
import { SystemError } from "../../../../../src/utils/errors/system.js";
import { CacheError } from "../../../../../src/utils/cache/error.js";
import type { LiveKitMediaService } from "../../../../../src/domain/call/media.js";
import type { RealtimeService } from "../../../../../src/domain/realtime/service.js";
import type { ConversationRepository } from "../../../../../src/domain/conversation/repository.js";
import { groupBusyOwner } from "../../../../../src/domain/call/group/lifecycle.js";
import { ids, callData, joinedData, MemoryGroupRepository } from "./fixtures.js";
import { CallService } from "../../../../../src/domain/call/service.js";
import type { CallRepository } from "../../../../../src/domain/call/repository.js";
import {
  CALL_DISCONNECT_GRACE_MS,
  GROUP_CALL_CLEANUP_RETRY_MS,
  GROUP_CALL_LEASE_TTL_MS,
  GROUP_CALL_LEASE_HEARTBEAT_MS,
  GROUP_CALL_ORPHAN_GRACE_MS,
  CALL_CLEANUP_LEASE_MS,
} from "../../../../../src/domain/call/constants.js";

describe("GroupCallService", () => {
  let repo: MemoryGroupRepository;
  let cache: MemoryCacheService;
  let service: GroupCallService;
  const media = { token: vi.fn(), remove: vi.fn(), deleteRoom: vi.fn() };
  const realtime = {
    emitGroupCallEvent: vi.fn(),
    emitPrivateCallHistoryUpdated: vi.fn(),
    joinCall: vi.fn(),
    leaveCall: vi.fn(),
  };
  const conversations = { isParticipant: vi.fn() };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
    vi.clearAllMocks();
    repo = new MemoryGroupRepository();
    cache = new MemoryCacheService();
    media.token.mockImplementation(async (callId: string) => ({
      serverUrl: "wss://media.test",
      room: callId,
      token: "private-token",
    }));
    media.remove.mockResolvedValue(undefined);
    media.deleteRoom.mockResolvedValue(undefined);
    conversations.isParticipant.mockResolvedValue(true);
    service = new GroupCallService(
      repo,
      cache,
      media as unknown as LiveKitMediaService,
      realtime as unknown as RealtimeService,
      conversations as unknown as ConversationRepository,
    );
    await service.onApplicationBootstrap();
  });
  afterEach(() => {
    service.onApplicationShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function seed(active = false) {
    const data = active ? joinedData() : callData();
    data.call.ownerInstanceId = service.instanceId;
    data.call.leaseExpiresAt = new Date(Date.now() + GROUP_CALL_LEASE_TTL_MS);
    repo.calls.set(data.call.id, data);
    for (const member of data.participants) {
      if (member.joinAttemptId)
        await cache.tryAcquireLock(
          activeCallUserKey(member.userId),
          groupBusyOwner(data.call.id, member.joinAttemptId),
          20_000,
        );
      await service.handleSocketConnected({ userId: member.userId, socketId: member.userId });
    }
    return data;
  }

  function otherInstance() {
    return new GroupCallService(
      repo,
      cache,
      media as unknown as LiveKitMediaService,
      realtime as unknown as RealtimeService,
      conversations as unknown as ConversationRepository,
    );
  }

  it("starts one snapshot/card with an accepted host, no token and no joined users", async () => {
    const result = await service.start(ids.caller, ids.conversation, "VIDEO");
    expect(result).toMatchObject({
      kind: "GROUP",
      status: "GROUP_INIT",
      joinedCount: 0,
      myState: "ACCEPTED",
      hostUserId: ids.caller,
    });
    expect(result).not.toHaveProperty("livekit");
    expect(result.myJoinAttemptId).toBeTruthy();
    expect(await cache.getRaw(activeCallUserKey(ids.member))).toBeNull();
    expect(realtime.emitGroupCallEvent).toHaveBeenCalledWith("call:incoming", expect.anything(), [
      ids.caller,
      ids.member,
      ids.third,
    ]);
  });

  it("releases only the failed start owner on a database error", async () => {
    repo.fail = new SystemError("database", "offline");
    await expect(service.start(ids.caller, ids.conversation, "VOICE")).rejects.toBeInstanceOf(
      SystemError,
    );
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
  });

  it("accepts without incrementing joinedCount and retries without moving acceptedAt or resetting the deadline", async () => {
    const data = await seed();
    const attemptId = uuidv7();
    await service.handleMediaState(
      { userId: ids.caller, socketId: ids.caller },
      { callId: data.call.id, joinAttemptId: ids.attempt, connectionState: "CONNECTED" },
    );
    const first = await service.join(ids.member, data.call.id, {
      joinAttemptId: attemptId,
      previousJoinAttemptId: null,
    });
    const acceptedAt = first.roster.find((p) => p.userId === ids.member)?.acceptedAt;
    vi.setSystemTime(Date.now() + 10_000);
    const second = await service.join(ids.member, data.call.id, {
      joinAttemptId: attemptId,
      previousJoinAttemptId: null,
    });
    expect(second.joinedCount).toBe(1);
    expect(second.livekit.token).toBe("private-token");
    expect(second.roster.find((p) => p.userId === ids.member)?.acceptedAt).toEqual(acceptedAt);
    vi.setSystemTime(Date.now() + 20_001);
    expect((await service.detail(ids.member, data.call.id)).myState).toBe("MISSED");
    expect(await cache.getRaw(activeCallUserKey(ids.member))).toBeNull();
  });

  it("counts only CONNECTED media and activates exactly once when two participants join", async () => {
    const data = await seed();
    const attemptId = uuidv7();
    await service.join(ids.member, data.call.id, {
      joinAttemptId: attemptId,
      previousJoinAttemptId: null,
    });
    const caller = { userId: ids.caller, socketId: ids.caller };
    const member = { userId: ids.member, socketId: ids.member };
    await service.handleMediaState(caller, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "CONNECTED",
    });
    const active = await service.handleMediaState(member, {
      callId: data.call.id,
      joinAttemptId: attemptId,
      connectionState: "CONNECTED",
    });
    const repeat = await service.handleMediaState(member, {
      callId: data.call.id,
      joinAttemptId: attemptId,
      connectionState: "CONNECTED",
    });
    expect(active).toMatchObject({ status: "GROUP_ACTIVE", joinedCount: 2 });
    expect(repeat.answeredAt).toEqual(active.answeredAt);
    expect(repeat.roster.find((p) => p.userId === ids.member)?.joinedAt).toEqual(
      active.roster.find((p) => p.userId === ids.member)?.joinedAt,
    );
    expect(JSON.stringify(realtime.emitGroupCallEvent.mock.calls)).not.toContain("private-token");
  });

  it("lets an invited member decline without closing the group", async () => {
    const data = await seed();
    expect(await service.reject(ids.member, data.call.id)).toMatchObject({
      myState: "DECLINED",
      status: "GROUP_INIT",
    });
    await service.reject(ids.member, data.call.id);
    expect((await service.active(ids.caller))?.id).toBe(data.call.id);
    expect(await service.active(ids.member)).toBeNull();
  });

  it("closes INIT on host cancel and closes every still-invited popup", async () => {
    const data = await seed();
    const result = await service.end(ids.caller, data.call.id, "cancel");
    expect(result).toMatchObject({
      status: "COMPLETED",
      endReason: "CANCELLED_BEFORE_ACTIVE",
      joinedCount: 0,
      hostUserId: null,
    });
    expect(realtime.emitGroupCallEvent).toHaveBeenCalledWith("call:ended", expect.anything(), [
      ids.caller,
      ids.member,
      ids.third,
    ]);
    expect(media.deleteRoom).toHaveBeenCalledExactlyOnceWith(data.call.id);
    await service.end(ids.caller, data.call.id, "end");
    expect(media.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("checks host permission before ending for everyone", async () => {
    const data = await seed(true);
    await expect(service.end(ids.member, data.call.id, "end")).rejects.toMatchObject(
      new BusinessError("FORBIDDEN"),
    );
    expect(repo.calls.get(data.call.id)?.call.status).toBe("GROUP_ACTIVE");
  });

  it("transfers host to the earliest JOINED user and removes the exact old media identity", async () => {
    const data = await seed(true);
    const attemptId = data.participants[0]!.joinAttemptId!;
    const result = await service.leave(ids.caller, data.call.id, attemptId);
    expect(result).toMatchObject({
      status: "GROUP_ACTIVE",
      joinedCount: 2,
      hostUserId: ids.member,
    });
    expect(media.remove).toHaveBeenCalledWith(data.call.id, attemptId);
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
  });

  it("rejects a stale attempt without removing the current attempt", async () => {
    const data = await seed(true);
    await expect(service.leave(ids.caller, data.call.id, uuidv7())).rejects.toBeInstanceOf(
      BusinessError,
    );
    expect(media.remove).not.toHaveBeenCalled();
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(
      groupBusyOwner(data.call.id, ids.attempt),
    );
  });

  it.each(["lock", "participant", "room"] as const)(
    "retries failed %s cleanup on repeated Leave/End after the DB has committed",
    async (operation) => {
      const data = await seed(true);
      const release = vi.spyOn(cache, "releaseLock");
      const cause = new SystemError("unavailable", "offline");
      if (operation === "lock") release.mockRejectedValueOnce(new CacheError("unlock"));
      if (operation === "participant") media.remove.mockRejectedValueOnce(cause);
      if (operation === "room") media.deleteRoom.mockRejectedValueOnce(cause);
      const action = () =>
        operation === "room"
          ? service.end(ids.caller, data.call.id, "end")
          : service.leave(ids.caller, data.call.id, ids.attempt);

      await expect(action()).rejects.toBeInstanceOf(SystemError);
      expect(repo.calls.get(data.call.id)?.participants[0]?.state).toBe("LEFT");
      if (operation === "lock")
        expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(
          groupBusyOwner(data.call.id, ids.attempt),
        );
      const events = realtime.emitGroupCallEvent.mock.calls.length;
      await expect(action()).resolves.toMatchObject({ myState: "LEFT" });
      expect(realtime.emitGroupCallEvent).toHaveBeenCalledTimes(events);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
      expect(release).toHaveBeenCalledTimes(
        operation === "room" ? 3 : operation === "lock" ? 2 : 1,
      );
      expect(media.remove).toHaveBeenCalledTimes(
        operation === "room" ? 0 : operation === "participant" ? 2 : 1,
      );
      expect(media.deleteRoom).toHaveBeenCalledTimes(operation === "room" ? 2 : 0);
      if (operation !== "room")
        await expect(
          service.join(ids.caller, data.call.id, {
            joinAttemptId: uuidv7(),
            previousJoinAttemptId: ids.attempt,
          }),
        ).resolves.toHaveProperty("livekit");
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(release).toHaveBeenCalledTimes(
        operation === "room" ? 3 : operation === "lock" ? 2 : 1,
      );
    },
  );

  it.each(["lock", "participant", "room"] as const)(
    "automatically retries failed %s cleanup without another client request",
    async (operation) => {
      const data = await seed(true);
      const release = vi.spyOn(cache, "releaseLock");
      const cause = new SystemError("unavailable", "offline");
      if (operation === "lock") release.mockRejectedValueOnce(new CacheError("unlock"));
      if (operation === "participant") media.remove.mockRejectedValueOnce(cause);
      if (operation === "room") media.deleteRoom.mockRejectedValueOnce(cause);
      await expect(
        operation === "room"
          ? service.end(ids.caller, data.call.id, "end")
          : service.leave(ids.caller, data.call.id, ids.attempt),
      ).rejects.toBeInstanceOf(SystemError);
      const mutations = repo.mutations.length;
      const events = realtime.emitGroupCallEvent.mock.calls.length;
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
      expect(release).toHaveBeenCalledTimes(
        operation === "room" ? 3 : operation === "lock" ? 2 : 1,
      );
      expect(media.remove).toHaveBeenCalledTimes(
        operation === "room" ? 0 : operation === "participant" ? 2 : 1,
      );
      expect(media.deleteRoom).toHaveBeenCalledTimes(operation === "room" ? 2 : 0);
      expect(repo.mutations).toHaveLength(mutations);
      expect(realtime.emitGroupCallEvent).toHaveBeenCalledTimes(events);
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(release).toHaveBeenCalledTimes(
        operation === "room" ? 3 : operation === "lock" ? 2 : 1,
      );
      expect(media.remove).toHaveBeenCalledTimes(
        operation === "room" ? 0 : operation === "participant" ? 2 : 1,
      );
      expect(media.deleteRoom).toHaveBeenCalledTimes(operation === "room" ? 2 : 0);
    },
  );

  it.each(["lock", "participant", "room"] as const)(
    "recovers failed %s cleanup after restarting before retry, including completed calls",
    async (operation) => {
      const data = await seed(true);
      if (operation === "lock")
        vi.spyOn(cache, "releaseLock").mockRejectedValueOnce(new CacheError("unlock"));
      if (operation === "participant")
        media.remove.mockRejectedValueOnce(new SystemError("unavailable", "offline"));
      if (operation === "room")
        media.deleteRoom.mockRejectedValueOnce(new SystemError("unavailable", "offline"));
      await expect(
        operation === "room"
          ? service.end(ids.caller, data.call.id, "end")
          : service.leave(ids.caller, data.call.id, ids.attempt),
      ).rejects.toBeInstanceOf(SystemError);
      expect(repo.cleanupJobs.size).toBe(1);
      expect([...repo.cleanupJobs.values()][0]).toMatchObject({
        callKind: "GROUP",
        callId: data.call.id,
      });
      service.onApplicationShutdown();
      const restarted = otherInstance();
      try {
        await restarted.onApplicationBootstrap();
        await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
        expect(repo.cleanupJobs.size).toBe(0);
        expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
        if (operation === "room") {
          expect(repo.calls.get(data.call.id)?.call.status).toBe("COMPLETED");
          await restarted.end(ids.caller, data.call.id, "end");
          expect(media.deleteRoom).toHaveBeenCalledTimes(2);
        } else {
          await expect(
            restarted.join(ids.caller, data.call.id, {
              joinAttemptId: uuidv7(),
              previousJoinAttemptId: ids.attempt,
            }),
          ).resolves.toHaveProperty("livekit");
        }
      } finally {
        restarted.onApplicationShutdown();
      }
    },
  );

  it("recovers cleanup when the process stops after committing state but before any side effect", async () => {
    const data = await seed(true);
    await repo.mutate(
      data.call.id,
      {
        type: "leave",
        userId: ids.caller,
        attemptId: ids.attempt,
        reason: "USER_LEAVE",
      },
      { now: new Date() },
    );
    expect(repo.cleanupJobs.size).toBe(2);
    expect(media.remove).not.toHaveBeenCalled();
    service.onApplicationShutdown();
    const restarted = otherInstance();
    try {
      await restarted.onApplicationBootstrap();
      expect(repo.cleanupJobs.size).toBe(0);
      expect(media.remove).toHaveBeenCalledExactlyOnceWith(data.call.id, ids.attempt);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
      expect(realtime.emitGroupCallEvent).not.toHaveBeenCalled();
    } finally {
      restarted.onApplicationShutdown();
    }
  });

  it("reclaims a crashed worker's jobs after its lease expires when two instances restart", async () => {
    const data = await seed(true);
    await repo.mutate(
      data.call.id,
      {
        type: "leave",
        userId: ids.caller,
        attemptId: ids.attempt,
        reason: "USER_LEAVE",
      },
      { now: new Date() },
    );
    await repo.claimCleanupJobs(uuidv7());
    service.onApplicationShutdown();
    const first = otherInstance();
    const second = otherInstance();
    try {
      await Promise.all([first.onApplicationBootstrap(), second.onApplicationBootstrap()]);
      expect(media.remove).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(CALL_CLEANUP_LEASE_MS);
      expect(repo.cleanupJobs.size).toBe(0);
      expect(media.remove).toHaveBeenCalledExactlyOnceWith(data.call.id, ids.attempt);
    } finally {
      first.onApplicationShutdown();
      second.onApplicationShutdown();
    }
  });

  it("recovers old-attempt cleanup after restart without releasing or removing a new attempt", async () => {
    const data = await seed(true);
    media.remove.mockRejectedValueOnce(new SystemError("unavailable", "offline"));
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    const attemptId = uuidv7();
    await repo.mutate(
      data.call.id,
      { type: "join", userId: ids.caller, attemptId, previousAttemptId: ids.attempt },
      { now: new Date() },
    );
    await cache.tryAcquireLock(
      activeCallUserKey(ids.caller),
      groupBusyOwner(data.call.id, attemptId),
      20_000,
    );
    service.onApplicationShutdown();
    const restarted = otherInstance();
    try {
      await restarted.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(media.remove.mock.calls).toEqual([
        [data.call.id, ids.attempt],
        [data.call.id, ids.attempt],
      ]);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(
        groupBusyOwner(data.call.id, attemptId),
      );
      expect(repo.calls.get(data.call.id)?.participants[0]?.joinAttemptId).toBe(attemptId);
      expect(repo.cleanupJobs.size).toBe(0);
    } finally {
      restarted.onApplicationShutdown();
    }
  });

  it("repeats already-successful effects safely after an acknowledgement failure and restart", async () => {
    const data = await seed(true);
    vi.spyOn(repo, "settleCleanupJobs").mockRejectedValueOnce(
      new SystemError("database", "offline"),
    );
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    expect(repo.cleanupJobs.size).toBe(2);
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
    service.onApplicationShutdown();
    const restarted = otherInstance();
    try {
      await restarted.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(CALL_CLEANUP_LEASE_MS);
      expect(repo.cleanupJobs.size).toBe(0);
      expect(media.remove).toHaveBeenCalledTimes(2);
    } finally {
      restarted.onApplicationShutdown();
    }
  });

  it("preserves a replacement Redis owner while recovering an old lock-release job after restart", async () => {
    const data = await seed(true);
    vi.spyOn(cache, "releaseLock").mockRejectedValueOnce(new CacheError("unlock"));
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    await cache.delete(activeCallUserKey(ids.caller));
    const replacement = groupBusyOwner(uuidv7(), uuidv7());
    await cache.tryAcquireLock(activeCallUserKey(ids.caller), replacement, 20_000);
    service.onApplicationShutdown();
    const restarted = otherInstance();
    try {
      await restarted.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(repo.cleanupJobs.size).toBe(0);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(replacement);
    } finally {
      restarted.onApplicationShutdown();
    }
  });

  it("leaves future direct cleanup jobs for a direct-call worker", async () => {
    const data = await seed(true);
    await repo.mutate(
      data.call.id,
      { type: "end", userId: ids.caller, mode: "end" },
      { now: new Date() },
    );
    const target = [...repo.cleanupJobs.values()].find((job) => job.operation === "DELETE_ROOM")!;
    repo.cleanupJobs.clear();
    const direct = { ...target, callKind: "DIRECT" as const };
    repo.cleanupJobs.set(direct.id, direct);
    const other = otherInstance();
    try {
      await other.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
      expect(repo.cleanupJobs.get(direct.id)).toEqual(direct);
      expect(media.deleteRoom).not.toHaveBeenCalled();
    } finally {
      other.onApplicationShutdown();
    }
  });

  it("retries only the old media attempt after the user has joined with a new attempt", async () => {
    const data = await seed(true);
    media.remove.mockRejectedValueOnce(new SystemError("unavailable", "offline"));
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    const attemptId = uuidv7();
    await service.join(ids.caller, data.call.id, {
      joinAttemptId: attemptId,
      previousJoinAttemptId: ids.attempt,
    });
    await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
    expect(media.remove.mock.calls).toEqual([
      [data.call.id, ids.attempt],
      [data.call.id, ids.attempt],
    ]);
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(
      groupBusyOwner(data.call.id, attemptId),
    );
    expect(repo.calls.get(data.call.id)?.participants[0]).toMatchObject({
      state: "ACCEPTED",
      joinAttemptId: attemptId,
    });
  });

  it("does not release a replacement lock when retrying cleanup for an older owner", async () => {
    const data = await seed(true);
    vi.spyOn(cache, "releaseLock").mockRejectedValueOnce(new CacheError("unlock"));
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    await cache.delete(activeCallUserKey(ids.caller));
    const newOwner = groupBusyOwner(uuidv7(), uuidv7());
    await cache.tryAcquireLock(activeCallUserKey(ids.caller), newOwner, 20_000);
    await service.leave(ids.caller, data.call.id, ids.attempt);
    expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBe(newOwner);
  });

  it("keeps retrying failed cleanup and cancels the retry timer on shutdown", async () => {
    const data = await seed(true);
    media.remove.mockRejectedValue(new SystemError("unavailable", "offline"));
    await expect(service.leave(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      SystemError,
    );
    await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
    expect(media.remove).toHaveBeenCalledTimes(2);
    service.onApplicationShutdown();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(GROUP_CALL_CLEANUP_RETRY_MS);
    expect(media.remove).toHaveBeenCalledTimes(2);
  });

  it("keeps the host and joinedAt through reconnect grace and does not let another live tab take over", async () => {
    const data = await seed(true);
    const context = { userId: ids.caller, socketId: ids.caller };
    await service.handleMediaState(context, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "CONNECTED",
    });
    const disconnected = await service.handleMediaState(context, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "RECONNECTING",
    });
    expect(disconnected).toMatchObject({
      myState: "RECONNECTING",
      hostUserId: ids.caller,
      joinedCount: 2,
    });
    await service.handleSocketConnected({ ...context, socketId: "other-tab" });
    await expect(
      service.handleMediaState(
        { ...context, socketId: "other-tab" },
        { callId: data.call.id, joinAttemptId: ids.attempt, connectionState: "CONNECTED" },
      ),
    ).rejects.toBeInstanceOf(BusinessError);
    vi.setSystemTime(Date.now() + 14_000);
    const recovered = await service.handleMediaState(context, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "CONNECTED",
    });
    expect(recovered.myState).toBe("JOINED");
    expect(recovered.roster[0]?.joinedAt).toEqual(data.participants[0]?.joinedAt);
  });

  it("restores a disconnected controlling socket only after media CONNECTED and within the original grace", async () => {
    const data = await seed(true);
    const context = { userId: ids.caller, socketId: ids.caller };
    await service.handleMediaState(context, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "CONNECTED",
    });
    await service.handleSocketDisconnected(context);
    await service.handleSocketConnected({ ...context, socketId: "reloaded" });
    expect((await service.detail(ids.caller, data.call.id)).myState).toBe("RECONNECTING");
    const result = await service.handleMediaState(
      { ...context, socketId: "reloaded" },
      { callId: data.call.id, joinAttemptId: ids.attempt, connectionState: "CONNECTED" },
    );
    expect(result.myState).toBe("JOINED");
  });

  it.each(["detail", "sync"] as const)(
    "preserves the persisted grace and host when another instance handles %s",
    async (operation) => {
      const data = await seed(true);
      const other = new GroupCallService(
        repo,
        cache,
        media as unknown as LiveKitMediaService,
        realtime as unknown as RealtimeService,
        conversations as unknown as ConversationRepository,
      );
      try {
        await service.handleMediaState(
          { userId: ids.caller, socketId: ids.caller },
          { callId: data.call.id, joinAttemptId: ids.attempt, connectionState: "RECONNECTING" },
        );
        const deadline = new Date(Date.now() + 15_000);
        expect(repo.calls.get(data.call.id)?.participants[0]?.reconnectExpiresAt).toEqual(deadline);
        vi.setSystemTime(Date.now() + 1_000);
        const read = async () =>
          operation === "detail"
            ? other.detail(ids.caller, data.call.id)
            : (await other.sync(ids.caller, [data.call.id])).calls[0];
        expect(await read()).toMatchObject({
          myState: "RECONNECTING",
          hostUserId: ids.caller,
          status: "GROUP_ACTIVE",
          reconnectExpiresAt: deadline,
        });
        vi.setSystemTime(deadline);
        expect(await read()).toMatchObject({
          myState: "LEFT",
          hostUserId: ids.member,
          status: "GROUP_ACTIVE",
        });
        expect(repo.calls.get(data.call.id)?.participants[0]?.reconnectExpiresAt).toBeNull();
      } finally {
        other.onApplicationShutdown();
      }
    },
  );

  it("ignores another instance's old timer after reconnect and preserves a newer grace on the same attempt", async () => {
    const data = await seed(true);
    const other = new GroupCallService(
      repo,
      cache,
      media as unknown as LiveKitMediaService,
      realtime as unknown as RealtimeService,
      conversations as unknown as ConversationRepository,
    );
    const context = { userId: ids.caller, socketId: "other-instance" };
    const dto = { callId: data.call.id, joinAttemptId: ids.attempt };
    try {
      await service.handleMediaState(
        { userId: ids.caller, socketId: ids.caller },
        { ...dto, connectionState: "RECONNECTING" },
      );
      await other.handleSocketConnected(context);
      await vi.advanceTimersByTimeAsync(5_000);
      const connected = await other.handleMediaState(context, {
        ...dto,
        connectionState: "CONNECTED",
      });
      expect(connected.myState).toBe("JOINED");
      expect(connected).not.toHaveProperty("reconnectExpiresAt");
      expect(repo.calls.get(data.call.id)?.participants[0]?.reconnectExpiresAt).toBeNull();
      await other.handleMediaState(context, { ...dto, connectionState: "RECONNECTING" });
      const deadline = new Date(Date.now() + 15_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await service.detail(ids.caller, data.call.id)).toMatchObject({
        myState: "RECONNECTING",
        hostUserId: ids.caller,
        reconnectExpiresAt: deadline,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await other.detail(ids.caller, data.call.id)).myState).toBe("LEFT");
    } finally {
      other.onApplicationShutdown();
    }
  });

  it("expires grace on read even if the timer callback has not run and rejects an old CONNECTED", async () => {
    const data = await seed(true);
    const context = { userId: ids.caller, socketId: ids.caller };
    await service.handleMediaState(context, {
      callId: data.call.id,
      joinAttemptId: ids.attempt,
      connectionState: "RECONNECTING",
    });
    vi.setSystemTime(Date.now() + 15_001);
    await expect(
      service.handleMediaState(context, {
        callId: data.call.id,
        joinAttemptId: ids.attempt,
        connectionState: "CONNECTED",
      }),
    ).rejects.toBeInstanceOf(BusinessError);
    expect(repo.calls.get(data.call.id)?.participants[0]?.state).toBe("LEFT");
    expect(repo.calls.get(data.call.id)?.call.status).toBe("GROUP_ACTIVE");
  });

  it("ends after the last reconnect grace when fewer than two participants remain", async () => {
    const data = await seed(true);
    await service.leave(ids.third, data.call.id, data.participants[2]!.joinAttemptId!);
    await service.handleMediaState(
      { userId: ids.caller, socketId: ids.caller },
      { callId: data.call.id, joinAttemptId: ids.attempt, connectionState: "RECONNECTING" },
    );
    vi.setSystemTime(Date.now() + 15_001);
    expect(await service.detail(ids.member, data.call.id)).toMatchObject({
      status: "COMPLETED",
      endReason: "INSUFFICIENT_PARTICIPANTS",
    });
  });

  it("ends an unanswered session and clears every timer on completion", async () => {
    const started = await service.start(ids.caller, ids.conversation, "VOICE");
    await vi.advanceTimersByTimeAsync(45_001);
    expect(await service.detail(ids.caller, started.id)).toMatchObject({
      status: "COMPLETED",
      durationSecs: 0,
    });
    expect(vi.getTimerCount()).toBe(2); // Service-wide lease and cleanup polling remain.
  });

  it("keeps completed known calls in sync, excludes unavailable ones and never returns tokens", async () => {
    const data = await seed();
    await service.end(ids.caller, data.call.id, "end");
    const result = await service.sync(ids.member, [data.call.id, ids.outsider]);
    expect(result.calls).toHaveLength(1);
    expect(result.unavailableCallIds).toEqual([ids.outsider]);
    expect(result.calls[0]?.status).toBe("COMPLETED");
    expect(JSON.stringify(result)).not.toContain("private-token");
  });

  it("hides history privately and clears only terminal entries", async () => {
    const data = await seed();
    await expect(service.hide(ids.caller, data.call.id)).rejects.toBeInstanceOf(BusinessError);
    await service.end(ids.caller, data.call.id, "end");
    await service.hide(ids.caller, data.call.id, "origin-tab");
    expect((await service.list(ids.caller, 10)).items).toEqual([]);
    expect((await service.list(ids.member, 10)).items).toHaveLength(1);
    expect(await service.clearHistory(ids.member)).toBe(true);
  });

  it("fails closed on Redis errors instead of reporting BUSY or MISSED", async () => {
    vi.spyOn(cache, "tryAcquireLock").mockRejectedValue(new CacheError("SET"));
    await expect(service.start(ids.caller, ids.conversation, "VOICE")).rejects.toBeInstanceOf(
      CacheError,
    );
    expect(repo.calls.size).toBe(0);
  });

  it("requires current membership for tokens and uses the attempt as the media identity", async () => {
    const data = await seed();
    await service.getToken(ids.caller, data.call.id, ids.attempt);
    expect(media.token).toHaveBeenCalledWith(data.call.id, ids.attempt, "Caller");
    data.participants[0]!.membership = "REVOKED";
    await expect(service.getToken(ids.caller, data.call.id, ids.attempt)).rejects.toBeInstanceOf(
      BusinessError,
    );
  });

  it("does not let an unknown snapshot user join a running call", async () => {
    const data = await seed();
    await expect(
      service.join(ids.outsider, data.call.id, {
        joinAttemptId: uuidv7(),
        previousJoinAttemptId: null,
      }),
    ).rejects.toBeInstanceOf(BusinessError);
  });

  it("reconciles only calls whose owner lease and protection period have expired", async () => {
    const data = await seed(true);
    data.call.leaseExpiresAt = new Date(Date.now() - GROUP_CALL_ORPHAN_GRACE_MS);
    await service.onApplicationBootstrap();
    expect(repo.calls.get(ids.call)?.call).toMatchObject({
      status: "COMPLETED",
      endReason: "SYSTEM_FAILURE",
    });
    expect(await service.hasBusyUsers([ids.caller])).toBe(false);
  });

  it("preserves a healthy owner's active call when another instance boots and keeps renewing", async () => {
    const data = await seed(true);
    const other = otherInstance();
    try {
      await other.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(GROUP_CALL_LEASE_TTL_MS * 3);
      expect(repo.calls.get(data.call.id)?.call).toMatchObject({
        status: "GROUP_ACTIVE",
        ownerInstanceId: service.instanceId,
      });
      expect(repo.calls.get(data.call.id)!.call.leaseExpiresAt!.getTime()).toBeGreaterThan(
        Date.now(),
      );
      expect(media.deleteRoom).not.toHaveBeenCalled();
    } finally {
      other.onApplicationShutdown();
    }
  });

  it("waits through lease expiry and protection before two nodes reconcile once", async () => {
    const data = await seed(true);
    const deadline = data.call.leaseExpiresAt!.getTime() + GROUP_CALL_ORPHAN_GRACE_MS;
    service.onApplicationShutdown();
    const first = otherInstance();
    const second = otherInstance();
    try {
      vi.setSystemTime(deadline - 1);
      await Promise.all([first.onApplicationBootstrap(), second.onApplicationBootstrap()]);
      expect(repo.calls.get(data.call.id)?.call.status).toBe("GROUP_ACTIVE");
      expect(media.deleteRoom).not.toHaveBeenCalled();
      vi.setSystemTime(deadline);
      await Promise.all([first.onApplicationBootstrap(), second.onApplicationBootstrap()]);
      expect(repo.calls.get(data.call.id)?.call).toMatchObject({
        status: "COMPLETED",
        endReason: "SYSTEM_FAILURE",
      });
      expect(media.deleteRoom).toHaveBeenCalledExactlyOnceWith(data.call.id);
      expect(
        realtime.emitGroupCallEvent.mock.calls.filter(([name]) => name === "call:ended"),
      ).toHaveLength(1);
    } finally {
      first.onApplicationShutdown();
      second.onApplicationShutdown();
    }
  });

  it("does not revive an expired owner lease or run its old deadline timers", async () => {
    const data = await seed();
    const expiry = data.call.leaseExpiresAt!;
    vi.setSystemTime(expiry.getTime() + 1);
    await service.onApplicationBootstrap();
    expect(repo.calls.get(data.call.id)?.call.leaseExpiresAt).toEqual(expiry);
    expect(repo.calls.get(data.call.id)?.call.status).toBe("GROUP_INIT");
    expect(vi.getTimerCount()).toBe(2);
    vi.setSystemTime(expiry.getTime() + GROUP_CALL_ORPHAN_GRACE_MS);
    await service.onApplicationBootstrap();
    expect(repo.calls.get(data.call.id)?.call.endReason).toBe("SYSTEM_FAILURE");
  });

  it("adopts legacy unowned calls and restores timers instead of ending them on boot", async () => {
    const data = await seed(true);
    data.call.ownerInstanceId = null;
    data.call.leaseExpiresAt = null;
    const other = otherInstance();
    try {
      await other.onApplicationBootstrap();
      expect(repo.calls.get(data.call.id)?.call).toMatchObject({
        status: "GROUP_ACTIVE",
        ownerInstanceId: other.instanceId,
      });
      expect(media.deleteRoom).not.toHaveBeenCalled();
    } finally {
      other.onApplicationShutdown();
    }
  });

  it("boots with a legacy reconnecting host and expires its backfilled grace without extending it on restart", async () => {
    const data = await seed(true);
    data.call.ownerInstanceId = null;
    data.call.leaseExpiresAt = null;
    data.participants[0]!.state = "RECONNECTING";
    data.participants[0]!.reconnectExpiresAt = null;
    const deadline = new Date(Date.now() + CALL_DISCONNECT_GRACE_MS);
    const other = otherInstance();
    try {
      await expect(other.onApplicationBootstrap()).resolves.toBeUndefined();
      expect(repo.calls.get(data.call.id)?.participants[0]).toMatchObject({
        state: "RECONNECTING",
        isHost: true,
        joinAttemptId: ids.attempt,
        reconnectExpiresAt: deadline,
      });
      await vi.advanceTimersByTimeAsync(CALL_DISCONNECT_GRACE_MS - 1);
      await other.onApplicationBootstrap();
      expect(repo.calls.get(data.call.id)?.participants[0]).toMatchObject({
        state: "RECONNECTING",
        isHost: true,
        reconnectExpiresAt: deadline,
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(repo.calls.get(data.call.id)?.participants[0]).toMatchObject({
        state: "LEFT",
        isHost: false,
        reconnectExpiresAt: null,
      });
      expect(media.remove).toHaveBeenCalledWith(data.call.id, ids.attempt);
      expect(await cache.getRaw(activeCallUserKey(ids.caller))).toBeNull();
    } finally {
      other.onApplicationShutdown();
    }
  });

  it.each([1, -1])(
    "keeps an existing reconnect deadline at offset %s when a new instance boots",
    async (offset) => {
      const data = await seed(true);
      const deadline = new Date(Date.now() + offset);
      data.participants[0]!.state = "RECONNECTING";
      data.participants[0]!.reconnectExpiresAt = deadline;
      const other = otherInstance();
      try {
        await other.onApplicationBootstrap();
        expect(repo.calls.get(data.call.id)?.participants[0]!.reconnectExpiresAt).toEqual(deadline);
      } finally {
        other.onApplicationShutdown();
      }
    },
  );

  it("does not restore leases or timers when the startup backfill fails", async () => {
    const cause = new SystemError("database", "offline");
    vi.spyOn(repo, "backfillReconnectDeadlines").mockRejectedValueOnce(cause);
    const renew = vi.spyOn(repo, "renewLeases");
    const other = otherInstance();
    try {
      await expect(other.onApplicationBootstrap()).rejects.toBe(cause);
      expect(renew).not.toHaveBeenCalled();
    } finally {
      other.onApplicationShutdown();
    }
  });

  it("renews on the next heartbeat after one failure without ending the call", async () => {
    const data = await seed(true);
    vi.spyOn(repo, "renewLeases").mockRejectedValueOnce(new SystemError("database", "offline"));
    await vi.advanceTimersByTimeAsync(GROUP_CALL_LEASE_HEARTBEAT_MS);
    expect(repo.calls.get(data.call.id)?.call.status).toBe("GROUP_ACTIVE");
    expect(media.deleteRoom).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GROUP_CALL_LEASE_HEARTBEAT_MS);
    expect(repo.calls.get(data.call.id)?.call).toMatchObject({
      status: "GROUP_ACTIVE",
    });
    expect(repo.calls.get(data.call.id)!.call.leaseExpiresAt!.getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(media.deleteRoom).not.toHaveBeenCalled();
  });

  it("performs membership side effects only after the conversation transaction has returned", async () => {
    const order: string[] = [];
    await service.withMembershipChange(ids.conversation, async (scope) => {
      expect(scope.changes).toEqual([]);
      order.push("committed");
      return "done";
    });
    expect(order).toEqual(["committed"]);
  });

  it("keeps only the viewer in historical roster after membership is revoked", async () => {
    const data = await seed(true);
    data.participants[1]!.membership = "REVOKED";

    const history = await service.list(ids.member, 10);
    expect(history.items[0]).toMatchObject({
      myState: "JOINED",
      roster: [{ userId: ids.member, state: "JOINED" }],
    });
    const historicalCall = history.items[0];
    if (!historicalCall || !("roster" in historicalCall))
      throw new Error("Expected a group call history item");
    expect(historicalCall.roster.map((member) => member.userId)).toEqual([ids.member]);
  });

  it("routes the group REST operations through the group lifecycle while preserving the direct boundary", async () => {
    const directRepo = {
      findById: vi.fn().mockResolvedValue(null),
      findByIds: vi.fn().mockResolvedValue([]),
      findActiveCallForUser: vi.fn().mockResolvedValue(null),
      hideAllHistoryForUser: vi.fn().mockResolvedValue(false),
    };
    const conversationRepo = {
      findById: vi.fn().mockResolvedValue({ kind: "GROUP", id: ids.conversation }),
    };
    const root = new CallService(
      directRepo as unknown as CallRepository,
      conversationRepo as unknown as ConversationRepository,
      cache,
      realtime as unknown as RealtimeService,
      relationshipRepositoryFixture(),
      directAccessFixture(),
      undefined,
      service,
    );
    const started = await root.initiateCall(ids.caller, {
      conversationId: ids.conversation,
      media: "VOICE",
    });
    const attemptId = uuidv7();
    await root.joinGroupCall(ids.member, started.id, {
      joinAttemptId: attemptId,
      previousJoinAttemptId: null,
    });
    await root.leaveGroupCall(ids.member, started.id, {
      joinAttemptId: attemptId,
      reason: "WINDOW_CLOSED",
    });
    expect(realtime.emitGroupCallEvent).toHaveBeenCalledWith(
      REALTIME_EVENTS.CALL_PARTICIPANT_LEFT,
      expect.objectContaining({ userId: ids.member, reason: "WINDOW_CLOSED" }),
      [],
    );
    expect((await root.getCallById(ids.caller, started.id)).status).toBe("GROUP_INIT");
    expect((await root.getActiveCall(ids.caller))?.id).toBe(started.id);
    expect((await root.syncCalls(ids.caller, started.id)).calls).toHaveLength(1);
    await expect(root.syncCalls(ids.caller, "not-a-uuid")).rejects.toBeInstanceOf(BusinessError);
    await root.rejectCall(ids.third, started.id);
    await root.acceptCall(ids.third, started.id, {
      joinAttemptId: uuidv7(),
      previousJoinAttemptId: null,
    });
    const mine = await root.getCallById(ids.caller, started.id);
    if (!("myJoinAttemptId" in mine) || !mine.myJoinAttemptId)
      throw new Error("Missing group attempt");
    expect((await root.getCallToken(ids.caller, started.id, mine.myJoinAttemptId)).token).toBe(
      "private-token",
    );
    await root.cancelCall(ids.caller, started.id);
    expect((await root.endCall(ids.caller, started.id)).status).toBe("COMPLETED");
    expect((await root.listCalls(ids.member, {})).items).toHaveLength(1);
    await root.hideCallHistory(ids.caller, started.id);
    await root.clearCallHistory(ids.member);
    expect((await root.listCalls(ids.member, {})).items).toHaveLength(0);
  });
});
