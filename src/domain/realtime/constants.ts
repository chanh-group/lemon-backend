// Realtime literals — single source of truth for gateway/service tuning and
// wire names. Do not inline these values at call sites (see AGENTS.md
// "no magic values").

import { TYPING_TTL_SECONDS } from "../../utils/cache/constants.js";

// A Redis failure must persist for this long before all sockets are forcibly
// disconnected; the debounce gives transient faults time to recover.
export const REDIS_DISCONNECT_GRACE_MS = 5_000;

// Typing indicator liveness window — the Redis typing key expires unless
// refreshed by continued keystrokes. Derived from the cache-level constant so
// both names share one source of truth.
export const TYPING_TTL_SECS = TYPING_TTL_SECONDS;

// Value stored in the Redis typing key — a presence marker, never parsed.
export const TYPING_KEY_VALUE = "1";

// Offline recheck delay after another node's heartbeat TTL lapses; the padding
// absorbs TTL/round-trip skew before the retry.
export const PRESENCE_RETRY_PADDING_MS = 1_000;

// Socket.io subscribe names (client → server).
export const SUBSCRIBE_EVENTS = {
  CONV_JOIN: "conv:join",
  CONV_LEAVE: "conv:leave",
  TYPING_START: "typing:start",
  TYPING_STOP: "typing:stop",
  PRESENCE_PING: "presence:ping",
  CALL_MEDIA_STATE: "call:media-state",
} as const;

// Socket.io emit names (server → client).
export const REALTIME_EVENTS = {
  READY: "ready",
  ERROR: "error",
  TYPING: "typing",
  MESSAGE_CORRELATED: "message:correlated",
  MESSAGE_NEW: "message:new",
  MESSAGE_UPDATED: "message:updated",
  MESSAGE_REVOKED: "message:revoked",
  MESSAGE_HIDDEN: "message:hidden",
  READ_UPDATED: "read:updated",
  MESSAGE_REACTION: "message:reaction",
  FRIEND_REQUEST_NEW: "friend:request:new",
  FRIEND_REQUEST_CANCELLED: "friend:request:cancelled",
  FRIEND_REQUEST_ACCEPTED: "friend:request:accepted",
  FRIEND_REQUEST_DECLINED: "friend:request:declined",
  FRIEND_REMOVED: "friend:removed",
  STORY_REACTION: "story:reaction",
  STORY_REACTION_REMOVED: "story:reaction:removed",
  CONVERSATION_CREATED: "conversation:created",
  CONVERSATION_UPDATED: "conversation:updated",
  CONVERSATION_DISBANDED: "conversation:disbanded",
  MEMBER_ADDED: "member:added",
  MEMBER_REMOVED: "member:removed",
  MEMBER_ROLE_CHANGED: "member:role-changed",
  CALL_INCOMING: "call:incoming",
  CALL_HISTORY_UPDATED: "call:history-updated",
  CALL_TIMELINE_UPDATED: "call:timeline-updated",
  CALL_ACCEPTED: "call:accepted",
  CALL_REJECTED: "call:rejected",
  CALL_CANCELLED: "call:cancelled",
  CALL_MISSED: "call:missed",
  CALL_ENDED: "call:ended",
  CALL_USER_DISCONNECTED: "call:user-disconnected",
  CALL_USER_RECONNECTED: "call:user-reconnected",
  CALL_PARTICIPANT_ACCEPTED: "call:participant-accepted",
  CALL_PARTICIPANT_DECLINED: "call:participant-declined",
  CALL_PARTICIPANT_MISSED: "call:participant-missed",
  CALL_PARTICIPANT_JOINED: "call:participant-joined",
  CALL_PARTICIPANT_RECONNECTING: "call:participant-reconnecting",
  CALL_PARTICIPANT_RECONNECTED: "call:participant-reconnected",
  CALL_PARTICIPANT_LEFT: "call:participant-left",
  CALL_HOST_TRANSFERRED: "call:host-transferred",
  CALL_UPDATED: "call:updated",
} as const;

// Error payloads emitted on the `error` event.
export const SOCKET_ERROR_CODES = {
  UNAUTHORIZED: "UNAUTHORIZED",
  UNAVAILABLE: "UNAVAILABLE",
  NOT_PARTICIPANT: "NOT_PARTICIPANT",
} as const;

// ioredis lifecycle events: FAILURE events are debounced into a forced socket
// disconnect; a RECOVERY event cancels the pending one.
export const REDIS_LIFECYCLE_EVENTS = {
  FAILURE: ["close", "end", "reconnecting", "error"],
  RECOVERY: ["ready", "connect"],
} as const;

export const CALL_DISCONNECT_HANDLER = Symbol("CALL_DISCONNECT_HANDLER");
// The group lifecycle service will provide this port; no placeholder handler may acknowledge success.
export const GROUP_CALL_SOCKET_HANDLER = Symbol("GROUP_CALL_SOCKET_HANDLER");
export const CALL_MEDIA_STATE_RATE_LIMIT_ACTION = "call-media-state";
export const SOCKET_UNKNOWN_IP = "unknown";

export interface CallDisconnectHandler {
  handleUserDisconnect(userId: string): Promise<void>;
  handleUserReconnect(userId: string): Promise<void>;
}
