import { RealtimeService } from "../../realtime/service.js";
import { REALTIME_EVENTS } from "../../realtime/constants.js";
import { CALL_RING_TIMEOUT_MS } from "../constants.js";
import { groupSummary } from "./mapper.js";
import type { GroupChange, GroupMember } from "./repository.js";

function participantEvent(
  realtime: RealtimeService,
  change: GroupChange,
  member: GroupMember,
  graces: ReadonlyMap<string, number>,
): void {
  const previous = change.before.participants.find((row) => row.userId === member.userId);
  if (previous?.state === member.state && previous.joinAttemptId === member.joinAttemptId) return;
  const summary = groupSummary(change.after);
  const data = {
    kind: "GROUP" as const,
    callId: summary.callId,
    conversationId: summary.conversationId,
    userId: member.userId,
    joinAttemptId: member.joinAttemptId,
    joinedCount: summary.joinedCount,
    hostUserId: summary.hostUserId,
  };
  if (member.state === "DECLINED")
    realtime.emitGroupCallEvent(REALTIME_EVENTS.CALL_PARTICIPANT_DECLINED, data, []);
  else if (member.state === "MISSED")
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_PARTICIPANT_MISSED,
      {
        ...data,
        reason:
          change.command.type === "expire" && change.command.phase === "join"
            ? "JOIN_TIMEOUT"
            : change.command.type === "media"
              ? "JOIN_FAILED"
              : "RING_TIMEOUT",
      },
      [],
    );
  else if (member.state === "LEFT")
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_PARTICIPANT_LEFT,
      {
        ...data,
        reason:
          change.command.type === "revoke"
            ? "MEMBERSHIP_REVOKED"
            : change.command.type === "expire"
              ? "DISCONNECTED_TIMEOUT"
              : change.command.type === "media"
                ? "JOIN_FAILED"
                : "USER_LEAVE",
      },
      [],
    );
  else if (member.joinAttemptId) {
    const attempt = { ...data, joinAttemptId: member.joinAttemptId };
    if (member.state === "ACCEPTED")
      realtime.emitGroupCallEvent(REALTIME_EVENTS.CALL_PARTICIPANT_ACCEPTED, attempt, []);
    else if (member.state === "RECONNECTING")
      realtime.emitGroupCallEvent(
        REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTING,
        {
          ...attempt,
          reconnectExpiresAt: new Date(graces.get(member.joinAttemptId) ?? Date.now()),
        },
        [],
      );
    else if (member.state === "JOINED" && previous?.state === "RECONNECTING")
      realtime.emitGroupCallEvent(REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTED, attempt, []);
    else if (member.state === "JOINED" && member.joinedAt)
      realtime.emitGroupCallEvent(
        REALTIME_EVENTS.CALL_PARTICIPANT_JOINED,
        { ...attempt, joinedAt: member.joinedAt },
        [],
      );
  }
}

export function emitGroupChange(
  realtime: RealtimeService,
  change: GroupChange,
  graces: ReadonlyMap<string, number>,
): void {
  if (change.outcome === "UNCHANGED") return;
  const { before, after } = change;
  const summary = groupSummary(after);
  if (change.command.type === "start")
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_INCOMING,
      {
        kind: "GROUP",
        callId: after.call.id,
        conversationId: after.call.conversationId,
        caller: after.caller,
        media: after.call.media,
        ringExpiresAt: new Date(after.call.startedAt.getTime() + CALL_RING_TIMEOUT_MS),
        placeholderMessageId: after.placeholderMessageId,
      },
      after.liveUserIds,
    );
  else if (after.call.status !== "COMPLETED" || change.command.type === "revoke")
    for (const member of after.participants) participantEvent(realtime, change, member, graces);
  const previousHostId = before.participants.find((member) => member.isHost)?.userId ?? null;
  if (summary.hostUserId && previousHostId !== summary.hostUserId)
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_HOST_TRANSFERRED,
      {
        kind: "GROUP",
        callId: summary.callId,
        conversationId: summary.conversationId,
        previousHostId,
        hostUserId: summary.hostUserId,
        joinedCount: summary.joinedCount,
      },
      [],
    );
  if (after.call.status === "COMPLETED" && after.call.endedAt && summary.endReason) {
    const recipients =
      change.command.type === "revoke" && change.command.reason === "GROUP_DISBANDED"
        ? before.participants.map((member) => member.userId)
        : after.liveUserIds;
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_ENDED,
      {
        kind: "GROUP",
        callId: summary.callId,
        conversationId: summary.conversationId,
        status: "COMPLETED",
        endedAt: after.call.endedAt,
        endReason: summary.endReason,
        durationSecs: summary.durationSecs,
        joinedCount: 0,
        hostUserId: null,
      },
      recipients,
    );
  }
  realtime.emitGroupCallEvent(REALTIME_EVENTS.CALL_UPDATED, summary, after.cardUserIds);
  realtime.emitGroupCallEvent(
    REALTIME_EVENTS.CALL_TIMELINE_UPDATED,
    {
      kind: "GROUP",
      callId: summary.callId,
      conversationId: summary.conversationId,
      placeholderMessageId: after.placeholderMessageId,
    },
    after.cardUserIds,
  );
  if (before.call.status !== after.call.status || change.command.type === "start")
    realtime.emitGroupCallEvent(
      REALTIME_EVENTS.CALL_HISTORY_UPDATED,
      { kind: "GROUP", callId: summary.callId, conversationId: summary.conversationId },
      after.historyUserIds,
    );
}
