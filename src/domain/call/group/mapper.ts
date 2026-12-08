import { BusinessError } from "../../../utils/errors/business.js";
import { SystemError } from "../../../utils/errors/system.js";
import { toCallResponse, toGroupCallSnapshotResponse } from "../dto/mapper.js";
import { CALL_RING_TIMEOUT_MS } from "../constants.js";
import { GROUP_BUSY_STATES } from "./lifecycle.js";
import type { Call } from "../schema.js";
import type { CallParticipant } from "../types.js";
import type { GroupCallData } from "./repository.js";
import { groupCallSummarySchema } from "../dto/response.js";

export function groupSummary(data: GroupCallData) {
  const result = groupCallSummarySchema.safeParse({
    kind: "GROUP" as const,
    callId: data.call.id,
    conversationId: data.call.conversationId,
    status: data.call.status,
    media: data.call.media,
    callerId: data.call.callerId,
    joinedCount: data.joinedCount,
    hostUserId: data.participants.find((member) => member.isHost)?.userId ?? null,
    placeholderMessageId: data.placeholderMessageId,
    startedAt: data.call.startedAt,
    answeredAt: data.call.answeredAt,
    endedAt: data.call.endedAt,
    endReason: data.call.endReason,
    durationSecs: data.call.durationSecs ?? 0,
  });
  if (!result.success)
    throw new SystemError("database", "Invalid group call summary", { cause: result.error });
  return result.data;
}

export function groupSnapshot(
  data: GroupCallData,
  userId: string,
  graceDeadlines: ReadonlyMap<string, number>,
  mode: "snapshot" | "history" = "snapshot",
) {
  const mine = data.participants.find((member) => member.userId === userId);
  if (!mine || !data.historyUserIds.includes(userId)) throw new BusinessError("CALL_NOT_FOUND");
  if (mode === "snapshot" && mine.membership !== "ACTIVE")
    throw new BusinessError("NOT_PARTICIPANT");
  const eligibility =
    data.call.status === "COMPLETED"
      ? "CALL_ENDED"
      : mine.membership !== "ACTIVE"
        ? "NOT_MEMBER"
        : GROUP_BUSY_STATES.has(mine.state)
          ? "ALREADY_PARTICIPATING"
          : "ALLOWED";
  return toGroupCallSnapshotResponse({
    ...groupSummary(data),
    id: data.call.id,
    calleeId: null,
    caller: data.caller,
    endReason: data.call.endReason as Parameters<
      typeof toGroupCallSnapshotResponse
    >[0]["endReason"],
    roster:
      mine.membership === "ACTIVE"
        ? data.participants.map((member) => ({
            ...member,
            username: member.user.username,
            fullName: member.user.fullName,
            avatarUrl: member.user.avatarUrl,
          }))
        : [],
    myState: mine.state,
    myJoinAttemptId: mine.joinAttemptId,
    joinEligibility: eligibility,
    serverTime: new Date(),
    ...(data.call.status !== "COMPLETED" && mine.state === "INVITED"
      ? { ringExpiresAt: new Date(data.call.startedAt.getTime() + CALL_RING_TIMEOUT_MS) }
      : {}),
    ...(mine.joinAttemptId && graceDeadlines.has(mine.joinAttemptId)
      ? { reconnectExpiresAt: new Date(graceDeadlines.get(mine.joinAttemptId)!) }
      : {}),
  });
}

export function directHistory(row: Call & { caller?: CallParticipant; callee?: CallParticipant }) {
  if (
    row.kind !== "DIRECT" ||
    row.calleeId === null ||
    row.status === "GROUP_INIT" ||
    row.status === "GROUP_ACTIVE"
  )
    throw new SystemError("database", "Invalid direct call history row");
  return toCallResponse({ ...row, calleeId: row.calleeId, status: row.status });
}
