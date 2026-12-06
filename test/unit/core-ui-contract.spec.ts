import { describe, expect, it } from "vitest";
import {
  DEFAULT_MESSAGE_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  MAX_MESSAGE_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "../../src/domain/pagination.constants.js";
import { REALTIME_EVENTS } from "../../src/domain/realtime/constants.js";
import { BUSINESS_STATUS } from "../../src/utils/errors/business.js";
import { ERROR_CODES } from "../../src/utils/errors/codes.js";

const UI_CONTRACT = {
  pagination: {
    defaultPageSize: 20,
    maxPageSize: 50,
    defaultMessagePageSize: 30,
    maxMessagePageSize: 50,
  },
  errors: {
    INVALID_CREDENTIALS: { code: "INVALID_CREDENTIALS", status: 401 },
    INVALID_SESSION: { code: "INVALID_SESSION", status: 401 },
    INVALID_OTP: { code: "INVALID_OTP", status: 400 },
    TOO_MANY_REQUESTS: { code: "TOO_MANY_REQUESTS", status: 429 },
    MESSAGE_NOT_FOUND: { code: "MESSAGE_NOT_FOUND", status: 404 },
    FRIEND_REQUEST_NOT_FOUND: { code: "FRIEND_REQUEST_NOT_FOUND", status: 404 },
    CALL_NOT_FOUND: { code: "CALL_NOT_FOUND", status: 404 },
    CALL_INVALID_STATE: { code: "CALL_INVALID_STATE", status: 409 },
  },
  realtimeEvents: {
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
  },
} as const;

describe("Core ↔ UI wire contract", () => {
  it("keeps pagination limits aligned with UI requests", () => {
    expect({
      defaultPageSize: DEFAULT_PAGE_SIZE,
      maxPageSize: MAX_PAGE_SIZE,
      defaultMessagePageSize: DEFAULT_MESSAGE_PAGE_SIZE,
      maxMessagePageSize: MAX_MESSAGE_PAGE_SIZE,
    }).toEqual(UI_CONTRACT.pagination);
  });

  it("keeps UI-consumed API error codes and HTTP statuses stable", () => {
    for (const [key, expected] of Object.entries(UI_CONTRACT.errors)) {
      expect(ERROR_CODES[key as keyof typeof ERROR_CODES]).toBe(expected.code);
      expect(BUSINESS_STATUS[key as keyof typeof BUSINESS_STATUS]).toBe(expected.status);
    }
  });

  it("keeps server-emitted conversation and call event names stable", () => {
    expect(REALTIME_EVENTS).toMatchObject(UI_CONTRACT.realtimeEvents);
  });
});
