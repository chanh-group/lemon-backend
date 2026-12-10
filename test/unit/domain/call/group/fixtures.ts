import { v7 as uuidv7 } from "uuid";
import type {
  GroupCallData,
  GroupCallRepository,
  GroupCommand,
  GroupStartInput,
  GroupTiming,
} from "../../../../../src/domain/call/group/repository.js";
import {
  groupCleanupJobs,
  reduceGroupCall,
  GROUP_BUSY_STATES,
} from "../../../../../src/domain/call/group/lifecycle.js";
import { BusinessError } from "../../../../../src/utils/errors/business.js";
import { ids as baseIds, caller } from "../../realtime/fixtures.js";
import {
  CALL_DISCONNECT_GRACE_MS,
  CALL_CLEANUP_BATCH_SIZE,
  CALL_CLEANUP_LEASE_MS,
  GROUP_CALL_CLEANUP_RETRY_MS,
  GROUP_CALL_LEASE_TTL_MS,
  GROUP_CALL_ORPHAN_GRACE_MS,
} from "../../../../../src/domain/call/constants.js";
import type { CallCleanupJob } from "../../../../../src/domain/call/schema.js";

export const ids = { ...baseIds, third: "0193a2b1-0000-7000-8000-000000000004" };

export function callData(now = new Date()): GroupCallData {
  const participants = [ids.caller, ids.member, ids.third].map((userId) => ({
    callId: ids.call,
    userId,
    state: userId === ids.caller ? ("ACCEPTED" as const) : ("INVITED" as const),
    isHost: userId === ids.caller,
    invitedAt: now,
    acceptedAt: userId === ids.caller ? now : null,
    joinedAt: null,
    leftAt: null,
    joinAttemptId: userId === ids.caller ? ids.attempt : null,
    reconnectExpiresAt: null,
    user: { ...caller, id: userId },
    membership: "ACTIVE" as const,
  }));
  return {
    call: {
      id: ids.call,
      conversationId: ids.conversation,
      callerId: ids.caller,
      calleeId: null,
      kind: "GROUP",
      media: "VOICE",
      status: "GROUP_INIT",
      startedAt: now,
      answeredAt: null,
      endedAt: null,
      endReason: null,
      ownerInstanceId: null,
      leaseExpiresAt: null,
      durationSecs: 0,
    },
    caller,
    participants,
    placeholderMessageId: ids.message,
    joinedCount: 0,
    liveUserIds: participants.map((p) => p.userId),
    cardUserIds: participants.map((p) => p.userId),
    historyUserIds: participants.map((p) => p.userId),
  };
}

/** The repository boundary is in memory; production transition functions run unchanged. */
export class MemoryGroupRepository implements GroupCallRepository {
  readonly calls = new Map<string, GroupCallData>();
  readonly hidden = new Set<string>();
  readonly mutations: GroupCommand[] = [];
  readonly cleanupJobs = new Map<string, CallCleanupJob>();
  findCount = 0;
  fail: Error | undefined;

  async start(input: GroupStartInput) {
    if (this.fail) throw this.fail;
    if (
      [...this.calls.values()].some(
        (row) =>
          row.call.conversationId === input.conversationId && row.call.status !== "COMPLETED",
      )
    )
      throw new BusinessError("CONFLICT");
    const data = callData(input.now);
    data.call = {
      ...data.call,
      id: input.id,
      conversationId: input.conversationId,
      callerId: input.callerId,
      media: input.media,
      ownerInstanceId: input.ownerInstanceId,
      leaseExpiresAt: new Date(input.now.getTime() + GROUP_CALL_LEASE_TTL_MS),
    };
    data.participants = data.participants.map((member) => ({
      ...member,
      callId: input.id,
      joinAttemptId: member.userId === input.callerId ? input.attemptId : null,
    }));
    this.calls.set(input.id, data);
    return data;
  }

  async findByIds(callIds: readonly string[]) {
    this.findCount++;
    if (this.fail) throw this.fail;
    return callIds.flatMap((id) => {
      const data = this.calls.get(id);
      return data ? [this.visible(data)] : [];
    });
  }

  async findRelevant(userId: string) {
    return [...this.calls.values()].filter(
      (data) =>
        data.call.status !== "COMPLETED" &&
        data.participants.some((member) => member.userId === userId),
    );
  }

  async mutate(callId: string, command: GroupCommand, timing: GroupTiming) {
    if (this.fail) throw this.fail;
    this.mutations.push(command);
    const before = this.calls.get(callId);
    if (!before) throw new BusinessError("CALL_NOT_FOUND");
    if (
      (command.type === "failure" &&
        (!before.call.ownerInstanceId ||
          !before.call.leaseExpiresAt ||
          before.call.leaseExpiresAt.getTime() + GROUP_CALL_ORPHAN_GRACE_MS > Date.now())) ||
      (timing.ownerInstanceId &&
        (before.call.ownerInstanceId !== timing.ownerInstanceId ||
          !before.call.leaseExpiresAt ||
          before.call.leaseExpiresAt.getTime() <= Date.now()))
    )
      return { before, after: before, outcome: "UNCHANGED" as const, command };
    const draft = reduceGroupCall(before, command, timing);
    const outcome =
      JSON.stringify({ call: before.call, participants: before.participants }) ===
      JSON.stringify({ call: draft.call, participants: draft.participants })
        ? ("UNCHANGED" as const)
        : ("CHANGED" as const);
    const after = {
      ...before,
      ...draft,
      joinedCount: draft.participants.filter((p) => p.state === "JOINED").length,
    };
    for (const target of groupCleanupJobs(before, after)) {
      if (
        [...this.cleanupJobs.values()].some(
          (job) =>
            job.callKind === target.callKind &&
            job.callId === target.callId &&
            job.operation === target.operation &&
            job.userId === (target.userId ?? null) &&
            job.joinAttemptId === (target.joinAttemptId ?? null),
        )
      )
        continue;
      const job: CallCleanupJob = {
        id: uuidv7(),
        callKind: target.callKind,
        callId: target.callId,
        userId: target.userId ?? null,
        joinAttemptId: target.joinAttemptId ?? null,
        operation: target.operation,
        attempts: 0,
        nextAttemptAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        createdAt: new Date(),
      };
      this.cleanupJobs.set(job.id, job);
    }
    this.calls.set(callId, after);
    return { before, after: this.visible(after), outcome, command };
  }

  async backfillReconnectDeadlines() {
    if (this.fail) throw this.fail;
    for (const data of this.calls.values()) {
      if (data.call.status === "COMPLETED") continue;
      for (const member of data.participants)
        if (member.state === "RECONNECTING" && member.reconnectExpiresAt === null)
          member.reconnectExpiresAt = new Date(Date.now() + CALL_DISCONNECT_GRACE_MS);
    }
  }

  async claimCleanupJobs(leaseToken: string, callId?: string) {
    if (this.fail) throw this.fail;
    const jobs = [...this.cleanupJobs.values()]
      .filter(
        (job) =>
          job.callKind === "GROUP" &&
          (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= Date.now()) &&
          (callId ? job.callId === callId : job.nextAttemptAt.getTime() <= Date.now()),
      )
      .sort(
        (a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id.localeCompare(b.id),
      )
      .slice(0, CALL_CLEANUP_BATCH_SIZE);
    for (const job of jobs) {
      job.leaseToken = leaseToken;
      job.leaseExpiresAt = new Date(Date.now() + CALL_CLEANUP_LEASE_MS);
      job.attempts++;
    }
    return jobs.map((job) => ({ ...job }));
  }

  async settleCleanupJobs(leaseToken: string, completed: string[], failed: string[]) {
    if (this.fail) throw this.fail;
    for (const id of completed)
      if (this.cleanupJobs.get(id)?.leaseToken === leaseToken) this.cleanupJobs.delete(id);
    for (const id of failed) {
      const job = this.cleanupJobs.get(id);
      if (job?.leaseToken !== leaseToken) continue;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
      job.nextAttemptAt = new Date(Date.now() + GROUP_CALL_CLEANUP_RETRY_MS);
    }
  }

  async findOrphaned() {
    return [...this.calls.values()].filter(
      (data) =>
        data.call.status !== "COMPLETED" &&
        data.call.ownerInstanceId &&
        data.call.leaseExpiresAt &&
        data.call.leaseExpiresAt.getTime() + GROUP_CALL_ORPHAN_GRACE_MS <= Date.now(),
    );
  }
  async renewLeases(ownerInstanceId: string) {
    const ids: string[] = [];
    for (const data of this.calls.values()) {
      if (data.call.status === "COMPLETED") continue;
      if (
        (data.call.ownerInstanceId === ownerInstanceId &&
          data.call.leaseExpiresAt &&
          data.call.leaseExpiresAt.getTime() > Date.now()) ||
        (data.call.ownerInstanceId === null && data.call.leaseExpiresAt === null)
      ) {
        data.call = {
          ...data.call,
          ownerInstanceId,
          leaseExpiresAt: new Date(Date.now() + GROUP_CALL_LEASE_TTL_MS),
        };
        ids.push(data.call.id);
      }
    }
    return ids;
  }
  async hasBusyUsers(userIds: readonly string[], exceptCallId?: string) {
    return [...this.calls.values()].some(
      (data) =>
        data.call.id !== exceptCallId &&
        data.call.status !== "COMPLETED" &&
        data.participants.some(
          (member) => userIds.includes(member.userId) && GROUP_BUSY_STATES.has(member.state),
        ),
    );
  }
  async history(userId: string, limit: number, _cursor?: string, conversationId?: string) {
    return {
      items: [...this.calls.values()]
        .filter(
          (data) =>
            data.participants.some((member) => member.userId === userId) &&
            !this.hidden.has(`${data.call.id}:${userId}`) &&
            (!conversationId || data.call.conversationId === conversationId),
        )
        .map((data) => data.call)
        .slice(0, limit),
      hasMore: false,
    };
  }
  async hide(callId: string, userId: string) {
    const key = `${callId}:${userId}`;
    if (this.hidden.has(key)) return false;
    this.hidden.add(key);
    return true;
  }
  async hideAll(userId: string) {
    let changed = false;
    for (const data of this.calls.values())
      if (data.call.status === "COMPLETED")
        changed = (await this.hide(data.call.id, userId)) || changed;
    return changed;
  }
  private visible(data: GroupCallData): GroupCallData {
    return {
      ...data,
      liveUserIds: data.participants.filter((p) => p.membership === "ACTIVE").map((p) => p.userId),
      historyUserIds: data.participants
        .filter((p) => !this.hidden.has(`${data.call.id}:${p.userId}`))
        .map((p) => p.userId),
    };
  }
}

export function joinedData(now = new Date()): GroupCallData {
  const data = callData(now);
  data.call.status = "GROUP_ACTIVE";
  data.call.answeredAt = now;
  data.participants = data.participants.map((member) => ({
    ...member,
    state: "JOINED",
    acceptedAt: now,
    joinedAt: now,
    joinAttemptId: member.joinAttemptId ?? uuidv7(),
  }));
  data.joinedCount = data.participants.length;
  return data;
}
