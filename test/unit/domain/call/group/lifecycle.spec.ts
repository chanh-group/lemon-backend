import { BusinessError } from "../../../../../src/utils/errors/business.js";
import { SystemError } from "../../../../../src/utils/errors/system.js";
import {
  chooseGroupHost,
  groupBusyOwner,
  groupDeadlines,
  reduceGroupCall,
} from "../../../../../src/domain/call/group/lifecycle.js";
import { callData, joinedData, ids } from "./fixtures.js";

describe("group call lifecycle", () => {
  const now = new Date("2026-12-08T10:00:00Z");
  const timing = { now };

  it("chooses the earliest joined active member and uses userId to break ties", () => {
    const data = joinedData(now);
    expect(chooseGroupHost([...data.participants].reverse())).toBe(ids.caller);
    data.participants[0]!.membership = "REVOKED";
    expect(chooseGroupHost(data.participants)).toBe(ids.member);
    data.participants[1]!.joinedAt = new Date(now.getTime() + 1);
    expect(chooseGroupHost(data.participants)).toBe(ids.third);
    expect(chooseGroupHost([])).toBeNull();
  });

  it("transfers the initial host if two other members connect first", () => {
    const data = callData(now);
    data.participants[1]!.state = "JOINED";
    data.participants[1]!.joinedAt = now;
    data.participants[2]!.state = "ACCEPTED";
    data.participants[2]!.acceptedAt = now;
    data.participants[2]!.joinAttemptId = ids.message;
    const after = reduceGroupCall(
      data,
      { type: "media", userId: ids.third, attemptId: ids.message, state: "CONNECTED" },
      timing,
    );
    expect(after.call.status).toBe("GROUP_ACTIVE");
    expect(after.participants.find((member) => member.isHost)?.userId).toBe(ids.member);
    expect(data.participants[0]!.isHost).toBe(true);
  });

  it("keeps ACCEPTED out of joined count and never extends a join deadline through RECONNECTING", () => {
    const data = callData(now);
    const after = reduceGroupCall(
      data,
      { type: "media", userId: ids.caller, attemptId: ids.attempt, state: "RECONNECTING" },
      timing,
    );
    expect(after.participants[0]!.state).toBe("ACCEPTED");
    expect(after.participants[0]!.acceptedAt).toEqual(now);
    expect(after.call.answeredAt).toBeNull();
  });

  it("records initial join failure as MISSED and a repeated join failure as LEFT", () => {
    const data = callData(now);
    data.participants[1]!.state = "ACCEPTED";
    data.participants[1]!.acceptedAt = now;
    data.participants[1]!.joinAttemptId = ids.message;
    const failed = reduceGroupCall(
      data,
      { type: "media", userId: ids.member, attemptId: ids.message, state: "DISCONNECTED" },
      timing,
    );
    expect(failed.participants[1]!.state).toBe("MISSED");
    data.participants[1]!.joinedAt = new Date(now.getTime() - 1000);
    const retried = reduceGroupCall(
      data,
      { type: "media", userId: ids.member, attemptId: ids.message, state: "DISCONNECTED" },
      timing,
    );
    expect(retried.participants[1]!.state).toBe("LEFT");
  });

  it("ignores a timer belonging to an older attempt", () => {
    const data = callData(now);
    const after = reduceGroupCall(
      data,
      { type: "expire", phase: "join", userId: ids.caller, attemptId: ids.message },
      { ...timing, now: new Date(now.getTime() + 31_000) },
    );
    expect(after.participants[0]!.state).toBe("ACCEPTED");
  });

  it("does not reuse a retired attempt or accept an incorrect previous attempt", () => {
    const data = callData(now);
    data.participants[1]!.state = "LEFT";
    data.participants[1]!.joinAttemptId = ids.message;
    expect(() =>
      reduceGroupCall(
        data,
        { type: "join", userId: ids.member, attemptId: ids.message, previousAttemptId: null },
        timing,
      ),
    ).toThrow(BusinessError);
    expect(() =>
      reduceGroupCall(
        data,
        { type: "join", userId: ids.member, attemptId: ids.attempt, previousAttemptId: null },
        timing,
      ),
    ).toThrow(BusinessError);
  });

  it("allows Join again with a new attempt without restoring the previous host", () => {
    const data = joinedData(now);
    data.participants[0]!.state = "LEFT";
    data.participants[0]!.isHost = false;
    data.participants[1]!.isHost = true;
    const result = reduceGroupCall(
      data,
      { type: "join", userId: ids.caller, attemptId: ids.message, previousAttemptId: ids.attempt },
      timing,
    );
    expect(result.participants[0]).toMatchObject({
      state: "ACCEPTED",
      isHost: false,
      joinAttemptId: ids.message,
    });
    expect(result.participants[1]!.isHost).toBe(true);
  });

  it("does not end an ACTIVE group at the ring deadline", () => {
    const data = joinedData(now);
    const after = reduceGroupCall(
      data,
      { type: "expire", phase: "ring" },
      { ...timing, now: new Date(now.getTime() + 45_000) },
    );
    expect(after.call.status).toBe("GROUP_ACTIVE");
  });

  it("ends an unanswered INIT without reporting a successful call duration", () => {
    const data = callData(now);
    data.participants[0]!.state = "JOINED";
    data.participants[0]!.joinedAt = now;
    const after = reduceGroupCall(
      data,
      { type: "expire", phase: "ring" },
      { ...timing, now: new Date(now.getTime() + 45_000) },
    );
    expect(after.call).toMatchObject({
      status: "COMPLETED",
      endReason: "NO_ANSWER_TIMEOUT",
      durationSecs: 0,
    });
    expect(after.participants.some((member) => member.isHost)).toBe(false);
  });

  it("waits for a valid reconnect grace and ends when that grace expires", () => {
    const data = joinedData(now);
    data.participants[0]!.state = "RECONNECTING";
    data.participants[2]!.state = "LEFT";
    data.participants[0]!.reconnectExpiresAt = new Date(now.getTime() + 15_000);
    const waiting = reduceGroupCall(
      data,
      { type: "expire", phase: "grace", userId: ids.caller, attemptId: ids.attempt },
      { now },
    );
    expect(waiting.call.status).toBe("GROUP_ACTIVE");
    const ended = reduceGroupCall(
      data,
      { type: "expire", phase: "grace", userId: ids.caller, attemptId: ids.attempt },
      { now: new Date(now.getTime() + 15_000) },
    );
    expect(ended.call.endReason).toBe("INSUFFICIENT_PARTICIPANTS");
  });

  it("caps completed duration at the max deadline even when timer processing is delayed", () => {
    const data = joinedData(now);
    const after = reduceGroupCall(
      data,
      { type: "expire", phase: "duration" },
      { ...timing, now: new Date(now.getTime() + 18_000_500) },
    );
    expect(after.call).toMatchObject({
      status: "COMPLETED",
      endReason: "MAX_DURATION",
      durationSecs: 18_000,
    });
  });

  it("does not extend the persisted reconnect deadline for repeated media notifications", () => {
    const data = joinedData(now);
    const command = {
      type: "media",
      userId: ids.caller,
      attemptId: ids.attempt,
      state: "RECONNECTING",
    } as const;
    const first = reduceGroupCall(data, command, timing);
    const after = reduceGroupCall({ ...data, ...first }, command, {
      now: new Date(now.getTime() + 5_000),
    });
    expect(after.participants[0]!.reconnectExpiresAt).toEqual(new Date(now.getTime() + 15_000));
  });

  it("ignores expired grace callbacks for a joined user or a newer attempt", () => {
    const data = joinedData(now);
    const command = {
      type: "expire",
      phase: "grace",
      userId: ids.caller,
      attemptId: ids.attempt,
    } as const;
    const later = { now: new Date(now.getTime() + 16_000) };
    expect(reduceGroupCall(data, command, later).participants[0]!.state).toBe("JOINED");
    data.participants[0]!.state = "RECONNECTING";
    data.participants[0]!.joinAttemptId = ids.message;
    data.participants[0]!.reconnectExpiresAt = new Date(now.getTime() + 30_000);
    expect(reduceGroupCall(data, command, later).participants[0]).toMatchObject({
      state: "RECONNECTING",
      joinAttemptId: ids.message,
      isHost: true,
    });
  });

  it("fails on a missing reconnect deadline instead of interpreting it as expired", () => {
    const data = joinedData(now);
    data.participants[0]!.state = "RECONNECTING";
    expect(() => groupDeadlines(data)).toThrow(SystemError);
    expect(() =>
      reduceGroupCall(
        data,
        { type: "expire", phase: "grace", userId: ids.caller, attemptId: ids.attempt },
        timing,
      ),
    ).toThrow(SystemError);
  });

  it("keeps owner identity scoped to both call and attempt", () => {
    expect(groupBusyOwner(ids.call, ids.attempt)).toBe(`${ids.call}:${ids.attempt}`);
    const data = callData(now);
    expect(groupDeadlines(data).map((deadline) => deadline.key)).toEqual([
      "ring",
      `join:${ids.attempt}`,
    ]);
    data.call.status = "COMPLETED";
    expect(groupDeadlines(data)).toEqual([]);
  });
});
