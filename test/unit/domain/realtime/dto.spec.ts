import { callMediaStateSchema } from "../../../../src/domain/realtime/dto/request.js";
import { toGroupCallEventPayload } from "../../../../src/domain/realtime/dto/mapper.js";
import { groupCallEventSchemas } from "../../../../src/domain/realtime/dto/response.js";
import { REALTIME_EVENTS, SUBSCRIBE_EVENTS } from "../../../../src/domain/realtime/constants.js";
import { SystemError } from "../../../../src/utils/errors/system.js";
import { ids, groupCallEvents } from "./fixtures.js";

describe("Group call wire DTOs", () => {
  it("declares every group event from the guide and the single client media-state message", () => {
    expect(SUBSCRIBE_EVENTS.CALL_MEDIA_STATE).toBe("call:media-state");
    expect(Object.keys(groupCallEventSchemas).sort()).toEqual(
      [
        "call:incoming",
        "call:participant-accepted",
        "call:participant-declined",
        "call:participant-missed",
        "call:participant-joined",
        "call:participant-reconnecting",
        "call:participant-reconnected",
        "call:participant-left",
        "call:host-transferred",
        "call:updated",
        "call:ended",
        "call:history-updated",
        "call:timeline-updated",
      ].sort(),
    );
  });

  it.each(["CONNECTED", "RECONNECTING", "DISCONNECTED"])(
    "accepts only identifiers and SDK state %s",
    (connectionState) => {
      expect(
        callMediaStateSchema.parse({
          callId: ids.call,
          joinAttemptId: ids.attempt,
          connectionState,
        }),
      ).toEqual({ callId: ids.call, joinAttemptId: ids.attempt, connectionState });
    },
  );

  it.each(groupCallEvents)(
    "projects the documented public $event payload",
    ({ event, payload }) => {
      expect(toGroupCallEventPayload(event, payload)).toEqual(payload);
    },
  );

  it("rejects a forged group ended event that still has joined users or a host", () => {
    const { payload } = groupCallEvents[10];
    expect(() =>
      toGroupCallEventPayload(REALTIME_EVENTS.CALL_ENDED, { ...payload, joinedCount: 1 } as never),
    ).toThrow(SystemError);
    expect(() =>
      toGroupCallEventPayload(REALTIME_EVENTS.CALL_ENDED, {
        ...payload,
        hostUserId: ids.caller,
      } as never),
    ).toThrow(SystemError);
  });

  it("accepts WINDOW_CLOSED as a participant-left reason", () => {
    const payload = {
      kind: "GROUP" as const,
      callId: ids.call,
      conversationId: ids.conversation,
      userId: ids.member,
      joinAttemptId: ids.attempt,
      reason: "WINDOW_CLOSED" as const,
      joinedCount: 1,
      hostUserId: ids.caller,
    };
    expect(toGroupCallEventPayload(REALTIME_EVENTS.CALL_PARTICIPANT_LEFT, payload)).toEqual(
      payload,
    );
  });

  it("can notify an invited member whose membership was revoked before any media attempt", () => {
    const event = REALTIME_EVENTS.CALL_PARTICIPANT_LEFT;
    const payload = {
      kind: "GROUP" as const,
      callId: ids.call,
      conversationId: ids.conversation,
      userId: ids.member,
      joinAttemptId: null,
      reason: "MEMBERSHIP_REVOKED" as const,
      joinedCount: 0,
      hostUserId: ids.caller,
    };
    expect(toGroupCallEventPayload(event, payload)).toEqual(payload);
  });

  it("normalizes UUID casing before dispatch so a canonical database snapshot matches the request", () => {
    expect(
      callMediaStateSchema.parse({
        callId: ids.call.toUpperCase(),
        joinAttemptId: ids.attempt.toUpperCase(),
        connectionState: "CONNECTED",
      }),
    ).toEqual({ callId: ids.call, joinAttemptId: ids.attempt, connectionState: "CONNECTED" });
  });
});
