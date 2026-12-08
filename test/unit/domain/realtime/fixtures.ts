import type { GroupCallSnapshotResponse } from "../../../../src/domain/call/dto/response.js";
import type {
  GroupCallEventName,
  GroupCallEventPayloads,
} from "../../../../src/domain/realtime/dto/response.js";
import { REALTIME_EVENTS } from "../../../../src/domain/realtime/constants.js";

export const ids = {
  caller: "0193a2b1-0000-7000-8000-000000000001",
  member: "0193a2b1-0000-7000-8000-000000000002",
  outsider: "0193a2b1-0000-7000-8000-000000000003",
  call: "0193a2b1-0000-7000-8000-000000000010",
  conversation: "0193a2b1-0000-7000-8000-000000000020",
  attempt: "0193a2b1-0000-7000-8000-000000000030",
  message: "0193a2b1-0000-7000-8000-000000000040",
};
export const now = new Date("2026-12-08T10:00:00Z");
export const caller = { id: ids.caller, username: "caller", fullName: "Caller", avatarUrl: null };
export const envelope = {
  kind: "GROUP" as const,
  callId: ids.call,
  conversationId: ids.conversation,
};
export const participant = {
  ...envelope,
  userId: ids.member,
  joinedCount: 1,
  hostUserId: ids.caller,
};
export const attempt = { ...participant, joinAttemptId: ids.attempt };
export const summary = {
  ...envelope,
  status: "GROUP_INIT" as const,
  media: "VOICE" as const,
  callerId: ids.caller,
  joinedCount: 0,
  hostUserId: ids.caller,
  placeholderMessageId: ids.message,
  startedAt: now,
  answeredAt: null,
  endedAt: null,
  endReason: null,
  durationSecs: 0,
};
export const snapshot: GroupCallSnapshotResponse = {
  id: ids.call,
  calleeId: null,
  ...summary,
  caller,
  roster: [
    {
      userId: ids.caller,
      username: "caller",
      fullName: "Caller",
      avatarUrl: null,
      state: "ACCEPTED",
      isHost: true,
      joinAttemptId: ids.attempt,
      invitedAt: now,
      acceptedAt: now,
      joinedAt: null,
      leftAt: null,
    },
  ],
  myState: "ACCEPTED",
  myJoinAttemptId: ids.attempt,
  joinEligibility: "ALREADY_PARTICIPATING",
  serverTime: now,
};

type EventCase = { event: GroupCallEventName; payload: GroupCallEventPayloads[GroupCallEventName] };
export const groupCallEvents: EventCase[] = [
  {
    event: REALTIME_EVENTS.CALL_INCOMING,
    payload: {
      ...envelope,
      caller,
      media: "VOICE",
      ringExpiresAt: now,
      placeholderMessageId: ids.message,
    },
  },
  { event: REALTIME_EVENTS.CALL_PARTICIPANT_ACCEPTED, payload: attempt },
  { event: REALTIME_EVENTS.CALL_PARTICIPANT_DECLINED, payload: participant },
  {
    event: REALTIME_EVENTS.CALL_PARTICIPANT_MISSED,
    payload: { ...participant, reason: "RING_TIMEOUT" },
  },
  { event: REALTIME_EVENTS.CALL_PARTICIPANT_JOINED, payload: { ...attempt, joinedAt: now } },
  {
    event: REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTING,
    payload: { ...attempt, reconnectExpiresAt: now },
  },
  { event: REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTED, payload: attempt },
  { event: REALTIME_EVENTS.CALL_PARTICIPANT_LEFT, payload: { ...attempt, reason: "USER_LEAVE" } },
  {
    event: REALTIME_EVENTS.CALL_HOST_TRANSFERRED,
    payload: { ...envelope, previousHostId: ids.caller, hostUserId: ids.member, joinedCount: 2 },
  },
  { event: REALTIME_EVENTS.CALL_UPDATED, payload: summary },
  {
    event: REALTIME_EVENTS.CALL_ENDED,
    payload: {
      ...envelope,
      status: "COMPLETED",
      endedAt: now,
      endReason: "HOST_ENDED",
      durationSecs: 10,
      joinedCount: 0,
      hostUserId: null,
    },
  },
  { event: REALTIME_EVENTS.CALL_HISTORY_UPDATED, payload: envelope },
  {
    event: REALTIME_EVENTS.CALL_TIMELINE_UPDATED,
    payload: { ...envelope, placeholderMessageId: ids.message },
  },
];
