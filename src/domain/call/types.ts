import { CALL_STATUS, CALL_END_REASON, CALL_MEDIA, CALL_REJECT_REASON } from "./constants.js";
export interface LiveKitConnectionDetails {
  serverUrl: string;
  room: string;
  token: string;
}

export type CallMedia = (typeof CALL_MEDIA)[keyof typeof CALL_MEDIA];

export type CallStatus = (typeof CALL_STATUS)[keyof typeof CALL_STATUS];

export type CallEndReason = (typeof CALL_END_REASON)[keyof typeof CALL_END_REASON];

export type CallRejectReason = (typeof CALL_REJECT_REASON)[keyof typeof CALL_REJECT_REASON];

export interface CallParticipant {
  id: string;
  username: string;
  fullName: string;
  avatarUrl: string | null;
}

export interface CallWithUsers {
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
  durationSecs: number | null;
  caller?: CallParticipant;
  callee?: CallParticipant;
}

export interface CallIncomingPayload {
  callId: string;
  conversationId: string;
  caller: CallParticipant;
  media: CallMedia;
}

export interface CallAcceptedPayload {
  callId: string;
  acceptedBy: string;
  answeredAt: Date;
  livekit?: LiveKitConnectionDetails;
}

export interface CallRejectedPayload {
  callId: string;
  rejectedBy: string;
  reason?: CallRejectReason;
}

export interface CallCancelledPayload {
  callId: string;
  cancelledBy: string;
}

export interface CallMissedPayload {
  callId: string;
  callerId: string;
  media: CallMedia;
  reason: CallEndReason;
}

export interface CallEndedPayload {
  callId: string;
  endedBy?: string;
  reason: CallEndReason;
  durationSecs: number;
}
