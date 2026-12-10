import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { v7 as uuidv7 } from "uuid";
import { CACHE_STORE, type CacheStore } from "../../../utils/cache/store.js";
import { activeCallUserKey } from "../../../utils/cache/keys.js";
import { BusinessError } from "../../../utils/errors/business.js";
import { SystemError } from "../../../utils/errors/system.js";
import {
  CONVERSATION_REPOSITORY,
  type ConversationRepository,
} from "../../conversation/repository.js";
import { RealtimeService } from "../../realtime/service.js";
import type { GroupCallSocketContext, GroupCallSocketHandler } from "../../realtime/types.js";
import type { CallMediaStateDto } from "../../realtime/dto/request.js";
import {
  CALL_ACTIVE_LOCK_TTL_SECONDS,
  CALL_RING_TIMEOUT_MS,
  GROUP_CALL_CLEANUP_RETRY_MS,
  GROUP_CALL_LOCK_BUFFER_SECONDS,
  GROUP_CALL_LEASE_HEARTBEAT_MS,
} from "../constants.js";
import { GROUP_BUSY_STATES, groupBusyOwner, groupDeadlines } from "./lifecycle.js";
import { LiveKitMediaService } from "../media.js";
import { emitGroupChange } from "./events.js";
import { directHistory, groupSnapshot } from "./mapper.js";
import {
  GROUP_CALL_REPOSITORY,
  type GroupCallData,
  type GroupCallRepository,
  type GroupChange,
  type GroupCommand,
  type GroupMembershipHandler,
  type GroupMembershipScope,
  type GroupMember,
} from "./repository.js";
import type { GroupJoinDto } from "../dto/request.js";

interface SocketBinding extends GroupCallSocketContext {
  callId: string;
  attemptId: string;
}

interface PendingCleanup {
  conversationId: string;
  operations: Map<string, () => Promise<void>>;
  timer?: ReturnType<typeof setTimeout>;
}

@Injectable()
export class GroupCallService
  implements
    GroupCallSocketHandler,
    GroupMembershipHandler,
    OnApplicationBootstrap,
    OnApplicationShutdown
{
  private readonly logger = new Logger(GroupCallService.name);
  readonly instanceId = uuidv7();
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private readonly sockets = new Map<string, string>();
  private readonly bindings = new Map<string, SocketBinding>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Keep failed effects separate from DB transitions, including UNCHANGED retries.
  private readonly pendingCleanups = new Map<string, PendingCleanup>();
  private state: "RUNNING" | "STOPPED" = "RUNNING";

  constructor(
    @Inject(GROUP_CALL_REPOSITORY) private readonly repo: GroupCallRepository,
    @Inject(CACHE_STORE) private readonly cache: CacheStore,
    private readonly media: LiveKitMediaService,
    private readonly realtime: RealtimeService,
    @Inject(CONVERSATION_REPOSITORY) private readonly conversations: ConversationRepository,
  ) {}

  onApplicationShutdown(): void {
    this.state = "STOPPED";
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const cleanup of this.pendingCleanups.values())
      if (cleanup.timer) clearTimeout(cleanup.timer);
    this.pendingCleanups.clear();
    this.bindings.clear();
    this.sockets.clear();
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    await this.repo.backfillReconnectDeadlines();
    await this.maintainLeases();
    this.scheduleLeaseHeartbeat();
  }

  private async maintainLeases(): Promise<void> {
    const ids = await this.repo.renewLeases(this.instanceId);
    const [owned, orphaned] = await Promise.all([
      this.repo.findByIds(ids),
      this.repo.findOrphaned(),
    ]);
    const owners = new Set(ids);
    for (const [key, timer] of this.timers)
      if (!owners.has(key.slice(0, key.indexOf(":")))) {
        clearTimeout(timer);
        this.timers.delete(key);
      }
    for (const data of owned) this.schedule(data);
    await Promise.all(
      orphaned.map((data) =>
        this.run(data.call.conversationId, async () => {
          try {
            await this.apply(data.call.id, { type: "failure" });
          } catch (err) {
            this.logger.error("Orphaned group call cleanup failed", { err });
          }
        }),
      ),
    );
  }

  private scheduleLeaseHeartbeat(): void {
    if (this.state === "STOPPED") return;
    this.leaseTimer = setTimeout(() => {
      this.maintainLeases()
        .catch((err: unknown) => this.logger.error("Group call lease maintenance failed", { err }))
        .finally(() => this.scheduleLeaseHeartbeat());
    }, GROUP_CALL_LEASE_HEARTBEAT_MS);
    this.leaseTimer.unref();
  }

  async start(userId: string, conversationId: string, media: "VOICE" | "VIDEO") {
    return this.run(conversationId, async () => {
      const id = uuidv7();
      const attemptId = uuidv7();
      const acquired = await this.acquire(userId, id, attemptId);
      let data: GroupCallData;
      try {
        data = await this.repo.start({
          id,
          conversationId,
          callerId: userId,
          attemptId,
          media,
          now: new Date(),
          ownerInstanceId: this.instanceId,
        });
      } catch (err) {
        if (acquired) await this.releaseBestEffort(userId, id, attemptId);
        throw err;
      }
      this.schedule(data);
      emitGroupChange(this.realtime, {
        before: data,
        after: data,
        outcome: "CHANGED",
        command: { type: "start" },
      });
      this.realtime.joinCall([userId], id);
      return groupSnapshot(data, userId);
    });
  }

  async join(userId: string, callId: string, dto: GroupJoinDto) {
    return this.withCall(callId, async (data) => {
      const mine = this.member(data, userId);
      if (data.call.status === "COMPLETED") throw new BusinessError("CALL_INVALID_STATE");
      if (mine.joinAttemptId === dto.joinAttemptId && !GROUP_BUSY_STATES.has(mine.state))
        throw new BusinessError("CALL_INVALID_STATE");
      if (
        mine.joinAttemptId !== dto.joinAttemptId &&
        (mine.joinAttemptId !== dto.previousJoinAttemptId || GROUP_BUSY_STATES.has(mine.state))
      )
        throw new BusinessError("CONFLICT");
      if (await this.repo.hasBusyUsers([userId], callId)) throw new BusinessError("CALL_USER_BUSY");
      const acquired = await this.acquire(userId, callId, dto.joinAttemptId);
      let after: GroupCallData;
      try {
        after = await this.apply(callId, {
          type: "join",
          userId,
          attemptId: dto.joinAttemptId,
          previousAttemptId: dto.previousJoinAttemptId,
        });
      } catch (err) {
        // If commit happened, the persisted attempt remains authoritative even if cleanup failed.
        const [current] = await this.repo.findByIds([callId]);
        if (
          acquired &&
          !current?.participants.some(
            (row) =>
              row.userId === userId &&
              row.joinAttemptId === dto.joinAttemptId &&
              GROUP_BUSY_STATES.has(row.state),
          )
        )
          await this.releaseBestEffort(userId, callId, dto.joinAttemptId);
        throw err;
      }
      this.realtime.joinCall([userId], callId);
      const livekit = await this.issueToken(after, userId, dto.joinAttemptId);
      return { ...groupSnapshot(after, userId), livekit };
    });
  }

  async getToken(userId: string, callId: string, attemptId: string) {
    return this.withCall(callId, (data) => this.issueToken(data, userId, attemptId));
  }

  async reject(userId: string, callId: string) {
    return this.action(callId, userId, { type: "reject", userId });
  }

  async leave(userId: string, callId: string, attemptId: string) {
    return this.action(callId, userId, { type: "leave", userId, attemptId });
  }

  async end(userId: string, callId: string, mode: "cancel" | "end") {
    return this.action(callId, userId, { type: "end", userId, mode });
  }

  async detail(userId: string, callId: string) {
    return this.withCall(callId, async (data) => groupSnapshot(data, userId));
  }

  async active(userId: string) {
    for (const initial of await this.repo.findRelevant(userId)) {
      if (!initial.liveUserIds.includes(userId)) continue;
      const mine = initial.participants.find((member) => member.userId === userId);
      if (mine && GROUP_BUSY_STATES.has(mine.state))
        return this.withCall(initial.call.id, async (data) => {
          const current = data.participants.find((row) => row.userId === userId);
          return data.call.status !== "COMPLETED" && current && GROUP_BUSY_STATES.has(current.state)
            ? groupSnapshot(data, userId)
            : null;
        });
    }
    return null;
  }

  async sync(userId: string, knownCallIds: readonly string[]) {
    const [relevant, known] = await Promise.all([
      this.repo.findRelevant(userId),
      this.repo.findByIds(knownCallIds),
    ]);
    const ids = [
      ...new Set([...relevant.map((row) => row.call.id), ...known.map((row) => row.call.id)]),
    ];
    return this.runMany(
      [...relevant, ...known].map((row) => row.call.conversationId),
      async () => {
        const snapshots: Array<ReturnType<typeof groupSnapshot>> = [];
        const unavailable = new Set(knownCallIds);
        // Batch the complete roster/profile snapshot; only overdue sessions need individual writes.
        for (let data of await this.repo.findByIds(ids)) {
          try {
            for (const deadline of groupDeadlines(data)) {
              if (data.call.status === "COMPLETED") break;
              if (deadline.at <= Date.now())
                data = await this.apply(data.call.id, deadline.command);
            }
            const snapshot = groupSnapshot(data, userId);
            snapshots.push(snapshot);
            unavailable.delete(data.call.id);
            if (snapshot.status !== "COMPLETED") this.realtime.joinCall([userId], data.call.id);
          } catch (err) {
            if (!(err instanceof BusinessError)) throw err;
          }
        }
        return {
          activeCall:
            snapshots.find(
              (row) =>
                row.status !== "COMPLETED" && row.myState && GROUP_BUSY_STATES.has(row.myState),
            ) ?? null,
          invitations: snapshots.filter(
            (row) => row.status !== "COMPLETED" && row.myState === "INVITED",
          ),
          calls: snapshots.filter((row) => knownCallIds.includes(row.callId)),
          unavailableCallIds: [...unavailable],
          serverTime: new Date(),
        };
      },
    );
  }

  async list(userId: string, limit: number, cursor?: string, conversationId?: string) {
    if (conversationId && !(await this.conversations.isParticipant(conversationId, userId)))
      throw new BusinessError("NOT_PARTICIPANT");
    const page = await this.repo.history(userId, limit, cursor, conversationId);
    const groups = await this.repo.findByIds(
      page.items.filter((row) => row.kind === "GROUP").map((row) => row.id),
    );
    return {
      ...page,
      items: page.items.map((row) => {
        if (row.kind === "DIRECT") return directHistory(row);
        const data = groups.find((group) => group.call.id === row.id);
        if (!data) throw new SystemError("database", "Group call history has no card");
        // Historical participants retain their personal history after losing membership.
        return groupSnapshot(data, userId, "history");
      }),
    };
  }

  async hide(userId: string, callId: string, socketId?: string): Promise<void> {
    await this.withCall(callId, async (data) => {
      if (!data.participants.some((member) => member.userId === userId))
        throw new BusinessError("CALL_NOT_FOUND");
      if (data.call.status !== "COMPLETED") throw new BusinessError("CALL_INVALID_STATE");
      if (await this.repo.hide(callId, userId))
        this.realtime.emitPrivateCallHistoryUpdated(userId, callId, socketId);
    });
  }

  async clearHistory(userId: string): Promise<boolean> {
    return this.repo.hideAll(userId);
  }

  async hasBusyUsers(userIds: readonly string[]): Promise<boolean> {
    return this.repo.hasBusyUsers(userIds);
  }

  async handleMediaState(context: GroupCallSocketContext, dto: CallMediaStateDto) {
    return this.withCall(dto.callId, async (data) => {
      const mine = this.member(data, context.userId);
      if (mine.joinAttemptId !== dto.joinAttemptId) throw new BusinessError("CONFLICT");
      this.assertController(context, mine, dto.connectionState);
      const after = await this.apply(dto.callId, {
        type: "media",
        userId: context.userId,
        attemptId: dto.joinAttemptId,
        state: dto.connectionState,
      });
      const participant = after.participants.find((member) => member.userId === context.userId);
      if (participant?.state === "JOINED" && dto.connectionState === "CONNECTED")
        this.bind(context, after, dto.joinAttemptId);
      return groupSnapshot(after, context.userId);
    });
  }

  async handleSocketConnected(context: GroupCallSocketContext): Promise<void> {
    this.sockets.set(context.socketId, context.userId);
    for (const data of await this.repo.findRelevant(context.userId))
      if (
        data.liveUserIds.includes(context.userId) &&
        data.participants.some(
          (member) => member.userId === context.userId && GROUP_BUSY_STATES.has(member.state),
        )
      )
        this.realtime.joinCall([context.userId], data.call.id);
  }

  async handleSocketDisconnected(context: GroupCallSocketContext): Promise<void> {
    this.sockets.delete(context.socketId);
    const bindings = [...this.bindings.values()].filter(
      (binding) => binding.socketId === context.socketId && binding.userId === context.userId,
    );
    await Promise.all(
      bindings.map((binding) =>
        this.withCall(binding.callId, async (data) => {
          const mine = data.participants.find((row) => row.userId === context.userId);
          if (mine?.joinAttemptId === binding.attemptId && mine.state === "JOINED")
            await this.apply(data.call.id, {
              type: "media",
              userId: context.userId,
              attemptId: binding.attemptId,
              state: "RECONNECTING",
            });
        }),
      ),
    );
  }

  async withMembershipChange<T>(
    conversationId: string,
    action: (scope: GroupMembershipScope) => Promise<T>,
  ): Promise<T> {
    return this.run(conversationId, async () => {
      const scope: GroupMembershipScope = {
        timing: { now: new Date() },
        changes: [],
      };
      const result = await action(scope);
      for (const change of scope.changes) await this.committed(change);
      return result;
    });
  }

  private member(data: GroupCallData, userId: string) {
    const mine = data.participants.find((member) => member.userId === userId);
    if (!mine) throw new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT");
    if (mine.membership !== "ACTIVE") throw new BusinessError("NOT_PARTICIPANT");
    return mine;
  }

  private async withCall<T>(
    callId: string,
    action: (data: GroupCallData) => Promise<T>,
  ): Promise<T> {
    const [lookup] = await this.repo.findByIds([callId]);
    if (!lookup) throw new BusinessError("CALL_NOT_FOUND");
    return this.run(lookup.call.conversationId, async () => {
      const [fresh] = await this.repo.findByIds([callId]);
      if (!fresh) throw new BusinessError("CALL_NOT_FOUND");
      let data = fresh;
      for (const deadline of groupDeadlines(data)) {
        if (data.call.status === "COMPLETED") break;
        if (deadline.at <= Date.now()) data = await this.apply(callId, deadline.command);
      }
      return action(data);
    });
  }

  private async action(callId: string, userId: string, command: GroupCommand) {
    return this.withCall(callId, async () =>
      groupSnapshot(await this.apply(callId, command), userId),
    );
  }

  private async apply(
    callId: string,
    command: GroupCommand,
    ownerInstanceId?: string,
  ): Promise<GroupCallData> {
    const now = Date.now();
    const change = await this.repo.mutate(callId, command, {
      now: new Date(now),
      ownerInstanceId,
    });
    await this.committed(change);
    return change.after;
  }

  private schedule(data: GroupCallData): void {
    if (this.state === "STOPPED") return;
    const prefix = `${data.call.id}:`;
    const desired =
      data.call.ownerInstanceId === this.instanceId &&
      data.call.leaseExpiresAt &&
      data.call.leaseExpiresAt.getTime() > Date.now()
        ? groupDeadlines(data)
        : [];
    const keys = new Set(desired.map((deadline) => `${prefix}${deadline.key}`));
    for (const [key, timer] of this.timers)
      if (key.startsWith(prefix) && !keys.has(key)) {
        clearTimeout(timer);
        this.timers.delete(key);
      }
    for (const deadline of desired) {
      const key = `${prefix}${deadline.key}`;
      if (this.timers.has(key)) continue;
      const timer = setTimeout(
        () => {
          this.timers.delete(key);
          this.run(data.call.conversationId, async () => {
            await this.apply(data.call.id, deadline.command, this.instanceId);
          }).catch((err: unknown) => {
            this.logger.error("Group call deadline processing failed", { err });
          });
        },
        Math.max(0, deadline.at - Date.now()),
      );
      timer.unref();
      this.timers.set(key, timer);
    }
  }

  private async run<T>(conversationId: string, action: () => Promise<T>): Promise<T> {
    if (this.state === "STOPPED")
      throw new SystemError("unavailable", "Group call service stopped");
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.queues.set(conversationId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.queues.get(conversationId) === tail) this.queues.delete(conversationId);
    }
  }

  private async runMany<T>(
    conversationIds: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(conversationIds)].sort();
    const next = (index: number): Promise<T> =>
      index === keys.length ? action() : this.run(keys[index]!, () => next(index + 1));
    return next(0);
  }

  private assertController(
    context: GroupCallSocketContext,
    member: GroupMember,
    state: "CONNECTED" | "RECONNECTING" | "DISCONNECTED",
  ): void {
    if (this.sockets.get(context.socketId) !== context.userId)
      throw new BusinessError("UNAUTHORIZED");
    if (!member.joinAttemptId) throw new BusinessError("CALL_INVALID_STATE");
    const binding = this.bindings.get(member.joinAttemptId);
    if (!binding || binding.socketId === context.socketId) return;
    if (
      state === "CONNECTED" &&
      member.state === "RECONNECTING" &&
      !this.sockets.has(binding.socketId)
    )
      return;
    throw new BusinessError("CONFLICT");
  }

  private bind(context: GroupCallSocketContext, data: GroupCallData, attemptId: string): void {
    this.bindings.set(attemptId, { ...context, attemptId, callId: data.call.id });
  }

  private record(change: GroupChange): void {
    for (const member of change.after.participants) {
      const previous = change.before.participants.find((row) => row.userId === member.userId);
      if (
        previous?.joinAttemptId &&
        (member.joinAttemptId !== previous.joinAttemptId || !GROUP_BUSY_STATES.has(member.state))
      ) {
        this.bindings.delete(previous.joinAttemptId);
      }
    }
  }

  private async committed(change: GroupChange): Promise<void> {
    this.record(change);
    this.schedule(change.after);
    this.enqueueCleanup(change);
    const revoked = change.command.type === "revoke" ? change.command.userIds : [];
    if (revoked.length) this.realtime.leaveCall([...revoked], change.after.call.id);
    emitGroupChange(this.realtime, change);
    if (change.after.call.status === "COMPLETED")
      this.realtime.leaveCall(
        change.before.participants.map((member) => member.userId),
        change.after.call.id,
      );
    await this.cleanup(change.after.call.id);
  }

  private enqueueCleanup(change: GroupChange): void {
    const { id: callId, conversationId } = change.after.call;
    const pending = this.pendingCleanups.get(callId) ?? {
      conversationId,
      operations: new Map<string, () => Promise<void>>(),
    };
    const released = change.before.participants.filter(
      (member) =>
        member.joinAttemptId &&
        GROUP_BUSY_STATES.has(member.state) &&
        !change.after.participants.some(
          (after) =>
            after.userId === member.userId &&
            after.joinAttemptId === member.joinAttemptId &&
            GROUP_BUSY_STATES.has(after.state),
        ),
    );
    const closed = change.after.call.status === "COMPLETED";
    for (const member of released) {
      const { userId, joinAttemptId } = member;
      const attemptId = joinAttemptId!;
      pending.operations.set(`lock:${userId}:${attemptId}`, () =>
        this.cache.releaseLock(activeCallUserKey(userId), groupBusyOwner(callId, attemptId)),
      );
      if (!closed)
        pending.operations.set(`media:${userId}:${attemptId}`, () =>
          this.media.remove(callId, attemptId),
        );
    }
    if (closed && change.outcome === "CHANGED")
      pending.operations.set("room", () => this.media.deleteRoom(callId));
    if (pending.operations.size) this.pendingCleanups.set(callId, pending);
  }

  private async cleanup(callId: string): Promise<void> {
    const pending = this.pendingCleanups.get(callId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = undefined;
    const operations = [...pending.operations];
    const results = await Promise.allSettled(operations.map(async ([, operation]) => operation()));
    for (const [index, result] of results.entries())
      if (result.status === "fulfilled") pending.operations.delete(operations[index]![0]);
    if (!pending.operations.size) this.pendingCleanups.delete(callId);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      this.scheduleCleanupRetry(callId, pending);
      throw new SystemError("unavailable", "Group call cleanup failed after commit", {
        cause: failed.reason,
      });
    }
  }

  private scheduleCleanupRetry(callId: string, pending: PendingCleanup): void {
    if (this.state === "STOPPED" || pending.timer) return;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      this.run(pending.conversationId, () => this.cleanup(callId)).catch((err: unknown) => {
        this.logger.error("Group call cleanup retry failed", { err });
      });
    }, GROUP_CALL_CLEANUP_RETRY_MS);
    pending.timer.unref();
  }

  private async acquire(userId: string, callId: string, attemptId: string): Promise<boolean> {
    const key = activeCallUserKey(userId);
    const owner = groupBusyOwner(callId, attemptId);
    // Fixed from acquire, long enough for init plus the full max duration. Retries never extend the TTL.
    const ttl =
      CALL_ACTIVE_LOCK_TTL_SECONDS +
      Math.ceil(CALL_RING_TIMEOUT_MS / 1000) +
      GROUP_CALL_LOCK_BUFFER_SECONDS;
    if (await this.cache.tryAcquireLock(key, owner, ttl)) return true;
    if ((await this.cache.getRaw(key)) === owner) return false;
    throw new BusinessError("CALL_USER_BUSY");
  }

  private async releaseBestEffort(
    userId: string,
    callId: string,
    attemptId: string,
  ): Promise<void> {
    try {
      await this.cache.releaseLock(activeCallUserKey(userId), groupBusyOwner(callId, attemptId));
    } catch (err) {
      this.logger.error("Group call lock rollback failed", { err });
    }
  }

  private async issueToken(data: GroupCallData, userId: string, attemptId: string) {
    const mine = this.member(data, userId);
    if (data.call.status === "COMPLETED" || !GROUP_BUSY_STATES.has(mine.state))
      throw new BusinessError("CALL_INVALID_STATE");
    if (mine.joinAttemptId !== attemptId) throw new BusinessError("CONFLICT");
    if (
      (await this.cache.getRaw(activeCallUserKey(userId))) !==
      groupBusyOwner(data.call.id, attemptId)
    )
      throw new SystemError("unavailable", "Group call busy ownership lost");
    return this.media.token(data.call.id, attemptId, mine.user.fullName || mine.user.username);
  }
}
