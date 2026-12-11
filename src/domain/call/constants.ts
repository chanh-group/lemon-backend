export {
  DEFAULT_PAGE_SIZE as DEFAULT_CALL_PAGE_SIZE,
  MAX_PAGE_SIZE as MAX_CALL_PAGE_SIZE,
} from "../pagination.constants.js";

export const CALL_RING_TIMEOUT_MS = 45_000; // 45 seconds ringing timeout
export const CALL_DISCONNECT_GRACE_MS = 15_000; // 15 seconds network reconnect grace period
export const CALL_RING_DISCONNECT_GRACE_MS = 5_500; // 5.5 seconds (long enough for an F5 reload)
export const CALL_RING_LOCK_TTL_SECONDS = 60; // 60 seconds Redis lock TTL for ringing phase (45s timeout + 15s buffer)
export const CALL_ACTIVE_LOCK_TTL_SECONDS = 18_000; // 5 hours Redis lock TTL for in-progress call
export const LIVEKIT_TOKEN_TTL_SECONDS = 60; // 1 minute LiveKit JWT token TTL
export const CALL_STALE_CLEANUP_CRON_EXPRESSION = "*/5 * * * *"; // Every 5 minutes

// Canonical direct-call wire values. Keep request allowlists narrower than internal reasons.
export const CALL_MEDIA = {
  VOICE: "VOICE",
  VIDEO: "VIDEO",
} as const;

export const CALL_STATUS = {
  INITIATED: "INITIATED",
  RINGING: "RINGING",
  ACCEPTED: "ACCEPTED",
  REJECTED: "REJECTED",
  MISSED: "MISSED",
  CANCELLED: "CANCELLED",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
} as const;

/** Call statuses considered live/in-progress (mirror of the terminal set in call/pg.ts). */
export const ACTIVE_CALL_STATUSES = [
  CALL_STATUS.INITIATED,
  CALL_STATUS.RINGING,
  CALL_STATUS.ACCEPTED,
] as const;

export const CALL_END_REASON = {
  CONTACT_UNAVAILABLE: "CONTACT_UNAVAILABLE",
  NORMAL: "NORMAL",
  REJECTED: "REJECTED",
  MISSED_TIMEOUT: "MISSED_TIMEOUT",
  CANCELLED: "CANCELLED",
  DISCONNECTED_TIMEOUT: "DISCONNECTED_TIMEOUT",
  MAX_DURATION: "MAX_DURATION",
  WINDOW_CLOSED: "WINDOW_CLOSED",
  USER_HANGUP: "USER_HANGUP",
  USER_DECLINED: "USER_DECLINED",
  CALLEE_OFFLINE: "CALLEE_OFFLINE",
  BUSY: "BUSY",
  FAILED: "FAILED",
} as const;

export const CALL_REJECT_REASON = {
  USER_DECLINED: "USER_DECLINED",
  CALLEE_OFFLINE: "CALLEE_OFFLINE",
  BUSY: "BUSY",
} as const;

export const CALL_END_REQUEST_REASON = {
  NORMAL: "NORMAL",
  WINDOW_CLOSED: "WINDOW_CLOSED",
  USER_HANGUP: "USER_HANGUP",
} as const;

export const GROUP_CALL_JOIN_TIMEOUT_MS = 30_000;
export const GROUP_CALL_SYNC_MAX_IDS = 50;
export const GROUP_CALL_MIN_MEMBERS = 2;
export const GROUP_CALL_LOCK_BUFFER_SECONDS = 60;
export const CALL_CLEANUP_RETRY_MS = 10_000;
export const GROUP_CALL_CLEANUP_RETRY_MS = CALL_CLEANUP_RETRY_MS;
export const CALL_CLEANUP_BATCH_SIZE = 100;
export const CALL_CLEANUP_LEASE_MS = 30_000;
export const GROUP_CALL_LEASE_HEARTBEAT_MS = 25_000;
export const GROUP_CALL_LEASE_TTL_MS = 60_000;
export const GROUP_CALL_ORPHAN_GRACE_MS = 15_000;
export const GROUP_CALL_MEMBERSHIP_HANDLER = Symbol("GROUP_CALL_MEMBERSHIP_HANDLER");
