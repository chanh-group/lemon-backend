import { BusinessError } from "../../../utils/errors/business.js";
import { SystemError } from "../../../utils/errors/system.js";
import type { NewCallCleanupJob } from "../schema.js";
import {
  CALL_ACTIVE_LOCK_TTL_SECONDS,
  CALL_DISCONNECT_GRACE_MS,
  CALL_RING_TIMEOUT_MS,
  GROUP_CALL_JOIN_TIMEOUT_MS,
  GROUP_CALL_MIN_MEMBERS,
} from "../constants.js";
import type {
  GroupCallData,
  GroupCallRow,
  GroupCommand,
  GroupMember,
  GroupTiming,
} from "./repository.js";

export const GROUP_BUSY_STATES: ReadonlySet<GroupMember["state"]> = new Set([
  "ACCEPTED",
  "JOINED",
  "RECONNECTING",
]);

export function groupBusyOwner(callId: string, attemptId: string): string {
  return `${callId}:${attemptId}`;
}

export function groupCleanupJobs(
  before: Pick<GroupCallData, "call" | "participants">,
  after: Pick<GroupCallData, "call" | "participants">,
): NewCallCleanupJob[] {
  const jobs: NewCallCleanupJob[] = [];
  const closed = after.call.status === "COMPLETED";
  for (const member of before.participants) {
    if (!member.joinAttemptId || !GROUP_BUSY_STATES.has(member.state)) continue;
    if (
      after.participants.some(
        (current) =>
          current.userId === member.userId &&
          current.joinAttemptId === member.joinAttemptId &&
          GROUP_BUSY_STATES.has(current.state),
      )
    )
      continue;
    const target = {
      callKind: "GROUP" as const,
      callId: after.call.id,
      userId: member.userId,
      joinAttemptId: member.joinAttemptId,
    };
    jobs.push({ ...target, operation: "RELEASE_LOCK" });
    if (!closed) jobs.push({ ...target, operation: "REMOVE_PARTICIPANT" });
  }
  if (closed && before.call.status !== "COMPLETED")
    jobs.push({ callKind: "GROUP", callId: after.call.id, operation: "DELETE_ROOM" });
  return jobs;
}

export function chooseGroupHost(participants: readonly GroupMember[]): string | null {
  const eligible = participants.filter(
    (member) => member.state === "JOINED" && member.membership === "ACTIVE",
  );
  eligible.sort(
    (a, b) =>
      (a.joinedAt?.getTime() ?? 0) - (b.joinedAt?.getTime() ?? 0) ||
      a.userId.localeCompare(b.userId),
  );
  return eligible[0]?.userId ?? null;
}

export function hasGroupGrace(member: GroupMember, timing: GroupTiming): boolean {
  return (
    member.state === "RECONNECTING" &&
    member.membership === "ACTIVE" &&
    member.joinAttemptId !== null &&
    reconnectDeadline(member).getTime() > timing.now.getTime()
  );
}

function reconnectDeadline(member: GroupMember): Date {
  if (!member.reconnectExpiresAt)
    throw new SystemError("database", "Reconnecting group participant has no deadline");
  return member.reconnectExpiresAt;
}

interface Draft {
  call: GroupCallRow;
  participants: GroupMember[];
}

function finish(draft: Draft, reason: string, now: Date): void {
  draft.call.status = "COMPLETED";
  draft.call.endedAt = now;
  draft.call.endReason = reason;
  draft.call.durationSecs = draft.call.answeredAt
    ? Math.max(0, Math.floor((now.getTime() - draft.call.answeredAt.getTime()) / 1000))
    : 0;
  for (const member of draft.participants) {
    member.isHost = false;
    member.reconnectExpiresAt = null;
    if (GROUP_BUSY_STATES.has(member.state)) {
      member.state = "LEFT";
      member.leftAt = now;
    } else if (member.state === "INVITED") member.state = "MISSED";
  }
}

function failAttempt(member: GroupMember, now: Date): void {
  member.state = member.joinedAt === null ? "MISSED" : "LEFT";
  member.leftAt = now;
  member.reconnectExpiresAt = null;
}

function join(
  member: GroupMember,
  command: Extract<GroupCommand, { type: "join" }>,
  now: Date,
): void {
  if (member.joinAttemptId === command.attemptId) {
    if (!GROUP_BUSY_STATES.has(member.state)) throw new BusinessError("CALL_INVALID_STATE");
    return;
  }
  if (member.joinAttemptId !== command.previousAttemptId || GROUP_BUSY_STATES.has(member.state))
    throw new BusinessError("CONFLICT");
  member.state = "ACCEPTED";
  member.joinAttemptId = command.attemptId;
  member.acceptedAt = now;
  member.leftAt = null;
  member.reconnectExpiresAt = null;
}

function media(
  member: GroupMember,
  command: Extract<GroupCommand, { type: "media" }>,
  timing: GroupTiming,
): void {
  const now = timing.now;
  if (member.state === "ACCEPTED") {
    if (
      now.getTime() >= (member.acceptedAt?.getTime() ?? 0) + GROUP_CALL_JOIN_TIMEOUT_MS ||
      command.state === "DISCONNECTED"
    )
      failAttempt(member, now);
    else if (command.state === "CONNECTED") {
      member.state = "JOINED";
      member.joinedAt = now;
    }
  } else if (member.state === "JOINED") {
    if (command.state !== "CONNECTED") {
      member.state = "RECONNECTING";
      member.reconnectExpiresAt = new Date(now.getTime() + CALL_DISCONNECT_GRACE_MS);
    }
  } else if (member.state === "RECONNECTING") {
    if (!hasGroupGrace(member, timing)) {
      member.state = "LEFT";
      member.leftAt = now;
      member.reconnectExpiresAt = null;
    } else if (command.state === "CONNECTED") {
      member.state = "JOINED";
      member.reconnectExpiresAt = null;
    }
  } else if (command.state !== "DISCONNECTED") throw new BusinessError("CALL_INVALID_STATE");
}

function expire(
  draft: Draft,
  command: Extract<GroupCommand, { type: "expire" }>,
  timing: GroupTiming,
): void {
  const now = timing.now;
  if (command.phase === "ring") {
    if (now.getTime() < draft.call.startedAt.getTime() + CALL_RING_TIMEOUT_MS) return;
    for (const member of draft.participants)
      if (member.state === "INVITED") member.state = "MISSED";
    if (draft.call.status === "GROUP_INIT") finish(draft, "NO_ANSWER_TIMEOUT", now);
  } else if (command.phase === "duration") {
    if (
      draft.call.answeredAt &&
      now.getTime() >= draft.call.answeredAt.getTime() + CALL_ACTIVE_LOCK_TTL_SECONDS * 1000
    )
      finish(
        draft,
        "MAX_DURATION",
        new Date(draft.call.answeredAt.getTime() + CALL_ACTIVE_LOCK_TTL_SECONDS * 1000),
      );
  } else {
    const member = draft.participants.find(
      (p) => p.userId === command.userId && p.joinAttemptId === command.attemptId,
    );
    if (!member) return;
    if (
      command.phase === "join" &&
      member.state === "ACCEPTED" &&
      now.getTime() >= (member.acceptedAt?.getTime() ?? 0) + GROUP_CALL_JOIN_TIMEOUT_MS
    )
      failAttempt(member, now);
    if (
      command.phase === "grace" &&
      member.state === "RECONNECTING" &&
      !hasGroupGrace(member, timing)
    ) {
      member.state = "LEFT";
      member.leftAt = now;
      member.reconnectExpiresAt = null;
    }
  }
}

function apply(draft: Draft, command: GroupCommand, timing: GroupTiming): void {
  if (command.type === "expire") return expire(draft, command, timing);
  if (command.type === "failure") return finish(draft, "SYSTEM_FAILURE", timing.now);
  if (command.type === "revoke") {
    if (command.reason === "GROUP_DISBANDED") return finish(draft, "GROUP_DISBANDED", timing.now);
    for (const member of draft.participants)
      if (command.userIds.includes(member.userId)) {
        member.state = "LEFT";
        member.leftAt = timing.now;
        member.reconnectExpiresAt = null;
      }
    return;
  }
  const member = draft.participants.find((p) => p.userId === command.userId);
  if (!member) throw new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT");
  if (member.membership !== "ACTIVE") throw new BusinessError("NOT_PARTICIPANT");
  if (
    "attemptId" in command &&
    command.type !== "join" &&
    member.joinAttemptId !== command.attemptId
  )
    throw new BusinessError("CONFLICT");
  if (command.type === "join") join(member, command, timing.now);
  else if (command.type === "media") media(member, command, timing);
  else if (command.type === "reject") {
    if (member.state === "INVITED") member.state = "DECLINED";
    else if (member.state !== "DECLINED") throw new BusinessError("CALL_INVALID_STATE");
  } else if (command.type === "leave") {
    if (GROUP_BUSY_STATES.has(member.state)) {
      member.state = "LEFT";
      member.leftAt = timing.now;
      member.reconnectExpiresAt = null;
    }
  } else {
    if (!member.isHost) throw new BusinessError("FORBIDDEN");
    if (
      command.mode === "cancel" &&
      (draft.call.status !== "GROUP_INIT" || member.userId !== draft.call.callerId)
    )
      throw new BusinessError("CALL_INVALID_STATE");
    finish(
      draft,
      draft.call.status === "GROUP_INIT" ? "CANCELLED_BEFORE_ACTIVE" : "HOST_ENDED",
      timing.now,
    );
  }
}

function settle(draft: Draft, previous: GroupCallData, timing: GroupTiming): void {
  if (draft.call.status === "COMPLETED") return;
  const oldHost = previous.participants.find((member) => member.isHost);
  const host = draft.participants.find((member) => member.userId === oldHost?.userId);
  if (
    draft.call.status === "GROUP_INIT" &&
    host &&
    (host.state === "LEFT" || host.state === "MISSED" || host.membership === "REVOKED")
  )
    return finish(draft, "CANCELLED_BEFORE_ACTIVE", timing.now);
  const joinedCount = draft.participants.filter(
    (member) => member.state === "JOINED" && member.membership === "ACTIVE",
  ).length;
  if (draft.call.status === "GROUP_INIT" && joinedCount >= GROUP_CALL_MIN_MEMBERS) {
    draft.call.status = "GROUP_ACTIVE";
    draft.call.answeredAt ??= timing.now;
  }
  const grace = draft.participants.some((member) => hasGroupGrace(member, timing));
  if (draft.call.status === "GROUP_ACTIVE" && joinedCount < GROUP_CALL_MIN_MEMBERS && !grace)
    return finish(draft, "INSUFFICIENT_PARTICIPANTS", timing.now);
  const keepHost =
    host?.membership === "ACTIVE" &&
    (host.state === "JOINED" || hasGroupGrace(host, timing) || draft.call.status === "GROUP_INIT");
  const nextHost = keepHost ? host.userId : chooseGroupHost(draft.participants);
  for (const member of draft.participants) member.isHost = member.userId === nextHost;
}

export function reduceGroupCall(
  data: GroupCallData,
  command: GroupCommand,
  timing: GroupTiming,
): Draft {
  if (data.call.status === "COMPLETED") {
    if (command.type === "join" || (command.type === "media" && command.state !== "DISCONNECTED"))
      throw new BusinessError("CALL_INVALID_STATE");
    if ("userId" in command) {
      const member = data.participants.find((p) => p.userId === command.userId);
      if (!member || member.membership !== "ACTIVE") throw new BusinessError("NOT_PARTICIPANT");
      if ("attemptId" in command && command.attemptId !== member.joinAttemptId)
        throw new BusinessError("CONFLICT");
    }
    return data;
  }
  const draft: Draft = {
    call: { ...data.call },
    participants: data.participants.map((member) => ({ ...member })),
  };
  apply(draft, command, timing);
  settle(draft, data, timing);
  return draft;
}

export function groupDeadlines(data: GroupCallData) {
  const deadlines: Array<{
    key: string;
    at: number;
    command: Extract<GroupCommand, { type: "expire" }>;
  }> = [];
  if (data.call.status === "COMPLETED") return deadlines;
  if (
    data.call.status === "GROUP_INIT" ||
    data.participants.some((member) => member.state === "INVITED")
  )
    deadlines.push({
      key: "ring",
      at: data.call.startedAt.getTime() + CALL_RING_TIMEOUT_MS,
      command: { type: "expire", phase: "ring" },
    });
  if (data.call.answeredAt)
    deadlines.push({
      key: "duration",
      at: data.call.answeredAt.getTime() + CALL_ACTIVE_LOCK_TTL_SECONDS * 1000,
      command: { type: "expire", phase: "duration" },
    });
  for (const member of data.participants) {
    if (!member.joinAttemptId) continue;
    const command = {
      type: "expire" as const,
      userId: member.userId,
      attemptId: member.joinAttemptId,
    };
    if (member.state === "ACCEPTED")
      deadlines.push({
        key: `join:${member.joinAttemptId}`,
        at: (member.acceptedAt?.getTime() ?? 0) + GROUP_CALL_JOIN_TIMEOUT_MS,
        command: { ...command, phase: "join" },
      });
    if (member.state === "RECONNECTING")
      deadlines.push({
        key: `grace:${member.joinAttemptId}:${reconnectDeadline(member).getTime()}`,
        at: reconnectDeadline(member).getTime(),
        command: { ...command, phase: "grace" },
      });
  }
  return deadlines;
}
