import { describe, expect, it } from "vitest";
import {
  CALL_MEDIA,
  CALL_STATUS,
  CALL_END_REASON,
  CALL_REJECT_REASON,
  CALL_END_REQUEST_REASON,
} from "../../../../src/domain/call/constants.js";
import { callMediaEnum, callStatusEnum } from "../../../../src/domain/call/schema.js";
import { endCallSchema, rejectCallSchema } from "../../../../src/domain/call/dto/request.js";

describe("canonical call wire contract", () => {
  it("preserves the database media/status enums and their order", () => {
    expect(Object.values(CALL_MEDIA)).toEqual(["VOICE", "VIDEO"]);
    expect(Object.values(CALL_STATUS)).toEqual([
      "INITIATED",
      "RINGING",
      "ACCEPTED",
      "REJECTED",
      "MISSED",
      "CANCELLED",
      "COMPLETED",
      "FAILED",
    ]);
    expect(callMediaEnum.enumValues).toEqual(["VOICE", "VIDEO"]);
    expect(callStatusEnum.enumValues).toEqual([
      ...Object.values(CALL_STATUS),
      "GROUP_INIT",
      "GROUP_ACTIVE",
    ]);
  });

  it("keeps internal reasons separate from command allowlists", () => {
    expect(Object.values(CALL_END_REASON)).toEqual([
      "CONTACT_UNAVAILABLE",
      "NORMAL",
      "REJECTED",
      "MISSED_TIMEOUT",
      "CANCELLED",
      "DISCONNECTED_TIMEOUT",
      "MAX_DURATION",
      "WINDOW_CLOSED",
      "USER_HANGUP",
      "USER_DECLINED",
      "CALLEE_OFFLINE",
      "BUSY",
      "FAILED",
    ]);
    expect(Object.values(CALL_REJECT_REASON)).toEqual(["USER_DECLINED", "CALLEE_OFFLINE", "BUSY"]);
    expect(Object.values(CALL_END_REQUEST_REASON)).toEqual([
      "NORMAL",
      "WINDOW_CLOSED",
      "USER_HANGUP",
    ]);
    for (const [key, value] of Object.entries({
      ...CALL_REJECT_REASON,
      ...CALL_END_REQUEST_REASON,
    })) {
      expect(CALL_END_REASON[key as keyof typeof CALL_END_REASON]).toBe(value);
    }
  });

  it.each(["NORMAL", "WINDOW_CLOSED", "USER_HANGUP"])(
    "accepts end reason %s but rejects it as a reject command",
    (reason) => {
      expect(endCallSchema.safeParse({ reason }).success).toBe(true);
      expect(rejectCallSchema.safeParse({ reason }).success).toBe(false);
    },
  );

  it.each(["USER_DECLINED", "CALLEE_OFFLINE", "BUSY"])(
    "accepts reject reason %s but rejects it as an end command",
    (reason) => {
      expect(rejectCallSchema.safeParse({ reason }).success).toBe(true);
      expect(endCallSchema.safeParse({ reason }).success).toBe(false);
    },
  );

  it.each(["DISCONNECTED_TIMEOUT", "MAX_DURATION", "future_reason"])(
    "rejects internal/unknown HTTP command reason %s",
    (reason) => {
      expect(endCallSchema.safeParse({ reason }).success).toBe(false);
      expect(rejectCallSchema.safeParse({ reason }).success).toBe(false);
    },
  );
});
