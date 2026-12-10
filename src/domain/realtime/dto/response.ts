import { z } from "zod";
import {
  callUserSummarySchema,
  groupCallEndReasonSchema,
  groupCallEnvelopeSchema,
  groupCallSummarySchema,
  type GroupCallSnapshotResponse,
} from "../../call/dto/response.js";
import type { BusinessCode } from "../../../utils/errors/codes.js";
import { REALTIME_EVENTS } from "../constants.js";

const participant = groupCallEnvelopeSchema.extend({
  userId: z.uuid(),
  joinedCount: z.number().int().nonnegative(),
  hostUserId: z.uuid().nullable(),
});
const attempt = participant.extend({ joinAttemptId: z.uuid() });

// Object schemas strip unknown fields recursively, including credentials and viewer-specific state.
export const groupCallEventSchemas = {
  [REALTIME_EVENTS.CALL_INCOMING]: groupCallEnvelopeSchema.extend({
    caller: callUserSummarySchema,
    media: z.enum(["VOICE", "VIDEO"]),
    ringExpiresAt: z.date(),
    placeholderMessageId: z.uuid(),
  }),
  [REALTIME_EVENTS.CALL_PARTICIPANT_ACCEPTED]: attempt,
  [REALTIME_EVENTS.CALL_PARTICIPANT_DECLINED]: participant,
  [REALTIME_EVENTS.CALL_PARTICIPANT_MISSED]: participant.extend({
    joinAttemptId: z.uuid().nullable().optional(),
    reason: z.enum(["RING_TIMEOUT", "JOIN_TIMEOUT", "JOIN_FAILED"]),
  }),
  [REALTIME_EVENTS.CALL_PARTICIPANT_JOINED]: attempt.extend({ joinedAt: z.date() }),
  [REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTING]: attempt.extend({ reconnectExpiresAt: z.date() }),
  [REALTIME_EVENTS.CALL_PARTICIPANT_RECONNECTED]: attempt,
  [REALTIME_EVENTS.CALL_PARTICIPANT_LEFT]: participant.extend({
    joinAttemptId: z.uuid().nullable(),
    reason: z.enum([
      "USER_LEAVE",
      "WINDOW_CLOSED",
      "DISCONNECTED_TIMEOUT",
      "MEMBERSHIP_REVOKED",
      "JOIN_FAILED",
    ]),
  }),
  [REALTIME_EVENTS.CALL_HOST_TRANSFERRED]: groupCallEnvelopeSchema.extend({
    previousHostId: z.uuid().nullable(),
    hostUserId: z.uuid(),
    joinedCount: z.number().int().nonnegative(),
  }),
  [REALTIME_EVENTS.CALL_UPDATED]: groupCallSummarySchema,
  [REALTIME_EVENTS.CALL_ENDED]: groupCallEnvelopeSchema.extend({
    status: z.literal("COMPLETED"),
    endedAt: z.date(),
    endReason: groupCallEndReasonSchema,
    durationSecs: z.number().int().nonnegative(),
    joinedCount: z.literal(0),
    hostUserId: z.null(),
  }),
  [REALTIME_EVENTS.CALL_HISTORY_UPDATED]: groupCallEnvelopeSchema,
  [REALTIME_EVENTS.CALL_TIMELINE_UPDATED]: groupCallEnvelopeSchema.extend({
    placeholderMessageId: z.uuid(),
  }),
};

export type GroupCallEventName = keyof typeof groupCallEventSchemas;
export type GroupCallEventPayloads = {
  [Event in GroupCallEventName]: z.infer<(typeof groupCallEventSchemas)[Event]>;
};

export type CallMediaStateAck =
  | { ok: true; data: { call: GroupCallSnapshotResponse } }
  | { ok: false; error: { code: BusinessCode | "UNAVAILABLE"; message: string } };
