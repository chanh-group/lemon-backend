import { REALTIME_EVENTS } from "./constants.js";
import type { GroupCallEventName, GroupCallEventPayloads } from "./dto/response.js";

// Socket.io room naming — single source of truth for room identifiers.
export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function convRoom(conversationId: string): string {
  return `conv:${conversationId}`;
}

export function callRoom(callId: string): string {
  return `call:${callId}`;
}

/** Recipients must already be authorized by the lifecycle service, including history boundaries. */
export function groupCallEventRooms<Event extends GroupCallEventName>(
  event: Event,
  payload: GroupCallEventPayloads[Event],
  recipientUserIds: readonly string[],
): string[] {
  const rooms = new Set<string>();
  const userOnly =
    event === REALTIME_EVENTS.CALL_INCOMING ||
    event === REALTIME_EVENTS.CALL_UPDATED ||
    event === REALTIME_EVENTS.CALL_HISTORY_UPDATED ||
    event === REALTIME_EVENTS.CALL_TIMELINE_UPDATED;
  if (!userOnly) rooms.add(callRoom(payload.callId));
  for (const userId of recipientUserIds) {
    if (
      event === REALTIME_EVENTS.CALL_INCOMING &&
      "caller" in payload &&
      userId === payload.caller.id
    )
      continue;
    rooms.add(userRoom(userId));
  }
  // Notify all tabs of the affected user, including when their call room was just revoked.
  if ("userId" in payload) rooms.add(userRoom(payload.userId));
  return [...rooms];
}
