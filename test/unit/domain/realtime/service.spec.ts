import { describe, expect, it, vi } from "vitest";
import { RealtimeService } from "../../../../src/domain/realtime/service.js";
import { REALTIME_EVENTS } from "../../../../src/domain/realtime/constants.js";
import { callRoom, convRoom, userRoom } from "../../../../src/domain/realtime/rooms.js";
import type { ChatGateway } from "../../../../src/domain/realtime/gateway.js";
import type { MessageResponse } from "../../../../src/domain/message/dto/response.js";
import { groupCallEvents, ids } from "./fixtures.js";

const message = { id: "m1" } as MessageResponse;

describe("RealtimeService", () => {
  function createService(to: ReturnType<typeof vi.fn>): RealtimeService {
    return new RealtimeService({ server: { to } } as unknown as ChatGateway);
  }

  describe("group call events", () => {
    it.each(groupCallEvents)(
      "emits $event once to the appropriate room union",
      ({ event, payload }) => {
        const emit = vi.fn();
        const to = vi.fn().mockReturnValue({ emit });
        const service = createService(to);
        const contaminated = {
          ...payload,
          token: "private-token",
          livekit: { token: "private-token" },
          myState: "LEFT",
          myJoinAttemptId: ids.attempt,
          joinEligibility: "BUSY",
        };
        service.emitGroupCallEvent(event, contaminated, [ids.caller, ids.member, ids.member]);

        const userOnly: ReadonlySet<string> = new Set([
          REALTIME_EVENTS.CALL_UPDATED,
          REALTIME_EVENTS.CALL_HISTORY_UPDATED,
          REALTIME_EVENTS.CALL_TIMELINE_UPDATED,
        ]);
        const expectedRooms =
          event === REALTIME_EVENTS.CALL_INCOMING
            ? [userRoom(ids.member)]
            : userOnly.has(event)
              ? [userRoom(ids.caller), userRoom(ids.member)]
              : [callRoom(ids.call), userRoom(ids.caller), userRoom(ids.member)];
        expect(to).toHaveBeenCalledExactlyOnceWith(expectedRooms);
        expect(emit).toHaveBeenCalledExactlyOnceWith(event, payload);
        const serialized = JSON.stringify(emit.mock.calls);
        expect(serialized).not.toContain("private-token");
        expect(serialized).not.toContain("myState");
        expect(serialized).not.toContain("myJoinAttemptId");
        expect(serialized).not.toContain("joinEligibility");
      },
    );

    it("strips nested caller credentials from incoming invitations", () => {
      const emit = vi.fn();
      const service = createService(vi.fn().mockReturnValue({ emit }));
      const invitation = groupCallEvents[0].payload;
      if (!("caller" in invitation)) throw new Error("Missing incoming fixture");
      service.emitGroupCallEvent(
        REALTIME_EVENTS.CALL_INCOMING,
        {
          ...invitation,
          caller: { ...invitation.caller, token: "nested-secret" },
        } as typeof invitation,
        [ids.member],
      );
      expect(emit).toHaveBeenCalledOnce();
      expect(JSON.stringify(emit.mock.calls)).not.toContain("nested-secret");
    });

    it("still reaches all tabs of a removed participant after their call room was revoked", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);
      const { event, payload } = groupCallEvents[7];
      service.emitGroupCallEvent(event, payload, []);
      expect(to).toHaveBeenCalledWith([callRoom(ids.call), userRoom(ids.member)]);
      expect(emit).toHaveBeenCalledOnce();
    });

    it("does not fall back to the conversation room when there are no authorized invitation recipients", () => {
      const to = vi.fn();
      const service = createService(to);
      service.emitGroupCallEvent(groupCallEvents[0].event, groupCallEvents[0].payload, [
        ids.caller,
      ]);
      expect(to).not.toHaveBeenCalled();
    });

    it("does not broadcast invalid payloads or fail the committed business action", () => {
      const to = vi.fn();
      const service = createService(to);
      expect(() =>
        service.emitGroupCallEvent(
          REALTIME_EVENTS.CALL_HISTORY_UPDATED,
          { kind: "GROUP", callId: "bad-id", conversationId: ids.conversation },
          [ids.caller],
        ),
      ).not.toThrow();
      expect(to).not.toHaveBeenCalled();
    });

    it("contains socket delivery failures and uninitialized-server delivery", () => {
      const to = vi.fn(() => {
        throw new Error("socket down");
      });
      const { event, payload } = groupCallEvents[1];
      expect(() => createService(to).emitGroupCallEvent(event, payload, [])).not.toThrow();
      const service = new RealtimeService({ server: undefined } as unknown as ChatGateway);
      expect(() => service.emitGroupCallEvent(event, payload, [])).not.toThrow();
    });
  });

  describe("emitNewMessage", () => {
    it("sends correlation only to the sender and omits it from the conversation broadcast", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);

      service.emitNewMessage("c1", { ...message, senderId: "u1", clientMsgId: "key" });

      expect(to.mock.calls.map(([room]) => room)).toEqual(["user:u1", "conv:c1"]);
      expect(emit).toHaveBeenNthCalledWith(1, "message:correlated", {
        conversationId: "c1",
        id: "m1",
        clientMsgId: "key",
      });
      expect(emit).toHaveBeenNthCalledWith(2, "message:new", { id: "m1", senderId: "u1" });
    });
    it("emits message:new exactly once to the conversation room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);

      service.emitNewMessage("c1", message);

      expect(to).toHaveBeenCalledTimes(1);
      expect(to).toHaveBeenCalledWith("conv:c1");
      expect(emit).toHaveBeenCalledWith("message:new", { id: "m1" });
    });

    it("emits recipient-specific payloads to individual user rooms", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);

      service.emitNewMessage("c1", message, [
        { userId: "u2", payload: message },
        { userId: "u3", payload: message },
      ]);

      expect(to).toHaveBeenCalledTimes(2);
      expect(to).toHaveBeenNthCalledWith(1, userRoom("u2"));
      expect(to).toHaveBeenNthCalledWith(2, userRoom("u3"));
      expect(emit).toHaveBeenCalledWith("message:new", { id: "m1" });
    });

    it("does nothing when the gateway server is not initialized", () => {
      const service = new RealtimeService({ server: undefined } as unknown as ChatGateway);

      expect(() => service.emitNewMessage("c1", message)).not.toThrow();
    });

    it("swallows socket emit failures", () => {
      const to = vi.fn().mockImplementation(() => {
        throw new Error("socket down");
      });
      const service = createService(to);

      expect(() => service.emitNewMessage("c1", message)).not.toThrow();
    });
  });

  describe("emitMessageRevoked", () => {
    it("includes the conversation id in the event payload", () => {
      const emit = vi.fn();
      const service = createService(vi.fn().mockReturnValue({ emit }));
      const deletedAt = new Date();

      service.emitMessageRevoked("c1", { id: "m1", deletedAt });

      expect(emit).toHaveBeenCalledWith("message:revoked", {
        id: "m1",
        deletedAt,
        conversationId: "c1",
      });
    });
  });

  describe("viewer-dependent event routing", () => {
    it("emits message:revoked to individual user rooms, not the conversation room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);

      service.emitMessageRevoked("c1", { id: "m1", deletedAt: new Date() }, ["u2", "u3"]);

      expect(to.mock.calls.map(([room]) => room)).toEqual([userRoom("u2"), userRoom("u3")]);
      expect(to).not.toHaveBeenCalledWith("conv:c1");
      expect(emit).toHaveBeenCalledTimes(2);
    });
  });

  describe("emitReadUpdated", () => {
    it("includes the conversation id in the event payload", () => {
      const emit = vi.fn();
      const service = createService(vi.fn().mockReturnValue({ emit }));
      const readAt = new Date();

      service.emitReadUpdated("c1", { userId: "u1", lastReadMessageId: "m1", readAt });

      expect(emit).toHaveBeenCalledWith("read:updated", {
        userId: "u1",
        lastReadMessageId: "m1",
        readAt,
        conversationId: "c1",
      });
    });
  });

  describe("emitFriendRequestReceived", () => {
    it("emits the request to only the recipient's user room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);
      const payload = {
        id: "request-id",
        user: { id: "requester-id", name: "Requester", username: "requester" },
      };

      service.emitFriendRequestReceived("recipient-id", payload);

      expect(to).toHaveBeenCalledWith(userRoom("recipient-id"));
      expect(emit).toHaveBeenCalledWith("friend:request:new", payload);
    });
  });

  describe("emitFriendRequestCancelled", () => {
    it("emits friend:request:cancelled to only the recipient's user room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);
      const payload = {
        requestId: "request-id",
        requesterId: "requester-id",
      };

      service.emitFriendRequestCancelled("recipient-id", payload);

      expect(to).toHaveBeenCalledWith(userRoom("recipient-id"));
      expect(emit).toHaveBeenCalledWith("friend:request:cancelled", payload);
    });

    it("swallows socket emit failures", () => {
      const to = vi.fn().mockImplementation(() => {
        throw new Error("socket down");
      });
      const service = createService(to);

      expect(() =>
        service.emitFriendRequestCancelled("recipient-id", {
          requestId: "request-id",
          requesterId: "requester-id",
        }),
      ).not.toThrow();
    });
  });

  describe("emitFriendRequestAccepted", () => {
    it("emits friend:request:accepted to only the requester's user room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);
      const payload = {
        requestId: "request-id",
        addresseeId: "addressee-id",
      };

      service.emitFriendRequestAccepted("requester-id", payload);

      expect(to).toHaveBeenCalledWith(userRoom("requester-id"));
      expect(emit).toHaveBeenCalledWith("friend:request:accepted", payload);
    });

    it("swallows socket emit failures", () => {
      const to = vi.fn().mockImplementation(() => {
        throw new Error("socket down");
      });
      const service = createService(to);

      expect(() =>
        service.emitFriendRequestAccepted("requester-id", {
          requestId: "request-id",
          addresseeId: "addressee-id",
        }),
      ).not.toThrow();
    });
  });

  describe("emitFriendRequestDeclined", () => {
    it("emits friend:request:declined to only the requester's user room", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);
      const payload = {
        requestId: "request-id",
        addresseeId: "addressee-id",
      };

      service.emitFriendRequestDeclined("requester-id", payload);

      expect(to).toHaveBeenCalledWith(userRoom("requester-id"));
      expect(emit).toHaveBeenCalledWith("friend:request:declined", payload);
    });

    it("swallows socket emit failures", () => {
      const to = vi.fn().mockImplementation(() => {
        throw new Error("socket down");
      });
      const service = createService(to);

      expect(() =>
        service.emitFriendRequestDeclined("requester-id", {
          requestId: "request-id",
          addresseeId: "addressee-id",
        }),
      ).not.toThrow();
    });
  });

  describe("emitFriendRemoved", () => {
    it("emits friend:removed to both users' rooms", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const service = createService(to);

      service.emitFriendRemoved("u1", "u2");

      expect(to).toHaveBeenCalledWith(userRoom("u1"));
      expect(to).toHaveBeenCalledWith(userRoom("u2"));
      expect(emit).toHaveBeenCalledWith("friend:removed", { friendId: "u2" });
      expect(emit).toHaveBeenCalledWith("friend:removed", { friendId: "u1" });
    });
  });

  describe("joinConversation", () => {
    it("makes every socket of each participant join the conversation room in one adapter call", () => {
      const socketsJoin = vi.fn();
      const inRoom = vi.fn().mockReturnValue({ socketsJoin });
      const service = new RealtimeService({ server: { in: inRoom } } as unknown as ChatGateway);

      service.joinConversation(["u1", "u2"], "c1");

      expect(inRoom).toHaveBeenCalledTimes(1);
      expect(inRoom).toHaveBeenCalledWith([userRoom("u1"), userRoom("u2")]);
      expect(socketsJoin).toHaveBeenCalledTimes(1);
      expect(socketsJoin).toHaveBeenCalledWith(convRoom("c1"));
    });

    it("does not touch the adapter when there are no participants", () => {
      const inRoom = vi.fn();
      const service = new RealtimeService({ server: { in: inRoom } } as unknown as ChatGateway);

      service.joinConversation([], "c1");

      expect(inRoom).not.toHaveBeenCalled();
    });

    it("does nothing when the gateway server is not initialized", () => {
      const service = new RealtimeService({ server: undefined } as unknown as ChatGateway);

      expect(() => service.joinConversation(["u1", "u2"], "c1")).not.toThrow();
    });

    it("swallows socket join failures", () => {
      const inRoom = vi.fn().mockImplementation(() => {
        throw new Error("socket down");
      });
      const service = new RealtimeService({ server: { in: inRoom } } as unknown as ChatGateway);

      expect(() => service.joinConversation(["u1"], "c1")).not.toThrow();
    });
  });

  describe("joinCall and leaveCall", () => {
    it("joins participants to call room", () => {
      const socketsJoin = vi.fn();
      const inRoom = vi.fn().mockReturnValue({ socketsJoin });
      const service = new RealtimeService({ server: { in: inRoom } } as unknown as ChatGateway);

      service.joinCall(["u1", "u2"], "call-1");

      expect(inRoom).toHaveBeenCalledWith([userRoom("u1"), userRoom("u2")]);
      expect(socketsJoin).toHaveBeenCalledWith(callRoom("call-1"));
    });

    it("leaves participants from call room", () => {
      const socketsLeave = vi.fn();
      const inRoom = vi.fn().mockReturnValue({ socketsLeave });
      const service = new RealtimeService({ server: { in: inRoom } } as unknown as ChatGateway);

      service.leaveCall(["u1", "u2"], "call-1");

      expect(inRoom).toHaveBeenCalledWith([userRoom("u1"), userRoom("u2")]);
      expect(socketsLeave).toHaveBeenCalledWith(callRoom("call-1"));
    });
  });

  describe("Call emission methods", () => {
    it("notifies only the owner's other sockets when call history is hidden", () => {
      const emit = vi.fn();
      const except = vi.fn().mockReturnValue({ emit });
      const to = vi.fn().mockReturnValue({ emit, except });
      const service = createService(to);

      service.emitPrivateCallHistoryUpdated("owner", "call-1", "source-tab");
      service.emitPrivateCallHistoryUpdated("owner", undefined, "user:owner");

      expect(to.mock.calls).toEqual([[userRoom("owner")], [userRoom("owner")]]);
      expect(except).toHaveBeenCalledExactlyOnceWith("source-tab");
      expect(emit.mock.calls).toEqual([
        [REALTIME_EVENTS.CALL_HISTORY_UPDATED, { callId: "call-1" }],
        [REALTIME_EVENTS.CALL_HISTORY_UPDATED, {}],
      ]);
    });

    it("emits call events to rooms safely", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit, to: vi.fn().mockReturnThis() });
      const service = createService(to);

      service.emitCallIncoming("u2", {
        callId: "call-1",
        conversationId: "conv-1",
        caller: { id: "u1", username: "u1", fullName: "User 1", avatarUrl: null },
        media: "VIDEO",
      });
      expect(to).toHaveBeenCalledWith(userRoom("u2"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_INCOMING, expect.any(Object));

      service.emitCallHistoryUpdated("call-1", "u1", "u2");
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_HISTORY_UPDATED, { callId: "call-1" });

      service.emitCallTimelineUpdated("conv-1", "call-1", "u1", "u2");
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_TIMELINE_UPDATED, {
        conversationId: "conv-1",
        callId: "call-1",
      });

      service.emitCallAccepted("call-1", {
        callId: "call-1",
        acceptedBy: "u2",
        answeredAt: new Date(),
      });
      expect(to).toHaveBeenCalledWith(callRoom("call-1"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_ACCEPTED, expect.any(Object));

      service.emitCallRejected("u1", {
        callId: "call-1",
        rejectedBy: "u2",
        reason: "BUSY",
      });
      expect(to).toHaveBeenCalledWith(userRoom("u1"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_REJECTED, expect.any(Object));

      service.emitCallCancelled("u2", {
        callId: "call-1",
        cancelledBy: "u1",
      });
      expect(to).toHaveBeenCalledWith(userRoom("u2"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_CANCELLED, expect.any(Object));

      service.emitCallMissed("u2", {
        callId: "call-1",
        callerId: "u1",
        media: "VOICE",
        reason: "MISSED_TIMEOUT",
      });
      expect(to).toHaveBeenCalledWith(userRoom("u2"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_MISSED, expect.any(Object));

      service.emitCallEnded("call-1", "u1", "u2", {
        callId: "call-1",
        endedBy: "u1",
        reason: "NORMAL",
        durationSecs: 10,
      });
      expect(to).toHaveBeenCalledWith(callRoom("call-1"));
      expect(to).toHaveBeenCalledWith(userRoom("u1"));
      expect(to).toHaveBeenCalledWith(userRoom("u2"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_ENDED, expect.any(Object));

      service.emitCallUserDisconnected("call-1", { callId: "call-1", userId: "u1" });
      expect(to).toHaveBeenCalledWith(callRoom("call-1"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_USER_DISCONNECTED, expect.any(Object));

      service.emitCallUserReconnected("call-1", { callId: "call-1", userId: "u1" });
      expect(to).toHaveBeenCalledWith(callRoom("call-1"));
      expect(emit).toHaveBeenCalledWith(REALTIME_EVENTS.CALL_USER_RECONNECTED, expect.any(Object));
    });
  });
});
