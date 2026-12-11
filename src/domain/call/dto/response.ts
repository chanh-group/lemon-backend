import type { RelationshipSnapshot } from "../../friend/policy.js";
import { z } from "zod";
import type { CallMedia, CallParticipant, CallStatus, LiveKitConnectionDetails } from "../types.js";
import { callParticipantStateEnum } from "../schema.js";

export interface DirectCallResponse {
  relationship?: RelationshipSnapshot;
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  media: CallMedia;
  status: CallStatus;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  endReason: string | null;
  durationSecs: number;
  caller?: CallParticipant;
  callee?: CallParticipant;
}

export type CallResponse = DirectCallResponse | GroupCallSnapshotResponse;
export type InitiateCallResponse = CallResponse;

export type AcceptCallResponse = CallResponse & { livekit: LiveKitConnectionDetails };

export interface CallTokenResponse {
  serverUrl: string;
  room: string;
  token: string;
}

export const groupCallEndReasonSchema = z.enum([
  "HOST_ENDED",
  "NO_ANSWER_TIMEOUT",
  "CANCELLED_BEFORE_ACTIVE",
  "INSUFFICIENT_PARTICIPANTS",
  "MAX_DURATION",
  "GROUP_DISBANDED",
  "SYSTEM_FAILURE",
]);

export const callUserSummarySchema = z.object({
  id: z.uuid(),
  username: z.string(),
  fullName: z.string(),
  avatarUrl: z.string().nullable(),
});

export const groupCallEnvelopeSchema = z.object({
  kind: z.literal("GROUP"),
  callId: z.uuid(),
  conversationId: z.uuid(),
});

export const groupCallSummarySchema = groupCallEnvelopeSchema.extend({
  status: z.enum(["GROUP_INIT", "GROUP_ACTIVE", "COMPLETED"]),
  media: z.enum(["VOICE", "VIDEO"]),
  callerId: z.uuid(),
  joinedCount: z.number().int().nonnegative(),
  hostUserId: z.uuid().nullable(),
  placeholderMessageId: z.uuid(),
  startedAt: z.date(),
  answeredAt: z.date().nullable(),
  endedAt: z.date().nullable(),
  endReason: groupCallEndReasonSchema.nullable(),
  durationSecs: z.number().int().nonnegative(),
});

const groupCallRosterMemberSchema = callUserSummarySchema.omit({ id: true }).extend({
  userId: z.uuid(),
  state: z.enum(callParticipantStateEnum.enumValues),
  isHost: z.boolean(),
  joinAttemptId: z.uuid().nullable(),
  invitedAt: z.date(),
  acceptedAt: z.date().nullable(),
  joinedAt: z.date().nullable(),
  leftAt: z.date().nullable(),
});

/** Private viewer snapshot shared by REST and media-state ACK; connection credentials are excluded. */
export const groupCallSnapshotSchema = groupCallSummarySchema.extend({
  id: z.uuid(),
  calleeId: z.null(),
  caller: callUserSummarySchema,
  roster: z.array(groupCallRosterMemberSchema),
  myState: z.enum(callParticipantStateEnum.enumValues).nullable(),
  myJoinAttemptId: z.uuid().nullable(),
  joinEligibility: z.enum([
    "ALLOWED",
    "ALREADY_PARTICIPATING",
    "BUSY",
    "NOT_INVITED",
    "NOT_MEMBER",
    "CALL_ENDED",
  ]),
  serverTime: z.date(),
  ringExpiresAt: z.date().optional(),
  reconnectExpiresAt: z.date().optional(),
});

export type GroupCallSummaryResponse = z.infer<typeof groupCallSummarySchema>;
export type GroupCallSnapshotResponse = z.infer<typeof groupCallSnapshotSchema>;
