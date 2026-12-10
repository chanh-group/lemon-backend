import { CALL_MEDIA } from "./constants.js";
import type { CursorPage } from "../shared.js";
import type { CallStatus, CallWithUsers } from "./types.js";

export interface CreateCallInput {
  id?: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  media: typeof CALL_MEDIA.VOICE | typeof CALL_MEDIA.VIDEO;
  status?: CallStatus;
}

export interface UpdateCallStatusInput {
  status: CallStatus;
  answeredAt?: Date;
  endedAt?: Date;
  endReason?: string;
}

export interface CallRepository {
  createCall(input: CreateCallInput): Promise<CallWithUsers>;
  findById(callId: string): Promise<CallWithUsers | null>;
  findByIds(callIds: readonly string[], userId: string): Promise<CallWithUsers[]>;
  findActiveCallForUser(userId: string): Promise<CallWithUsers | null>;
  updateStatus(
    callId: string,
    expectedStatuses: CallStatus[],
    updates: UpdateCallStatusInput,
  ): Promise<CallWithUsers | null>;
  findCallsByConversation(
    conversationId: string,
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<CursorPage<CallWithUsers>>;
  findCallsByUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<CursorPage<CallWithUsers>>;
  cleanupStaleCalls(thresholdDate?: Date): Promise<Array<CallWithUsers>>;
  isHiddenForUser(callId: string, userId: string): Promise<boolean>;
  hideHistoryForUser(callId: string, userId: string): Promise<boolean>;
  hideAllHistoryForUser(userId: string): Promise<boolean>;
}

export const CALL_REPOSITORY = Symbol("CALL_REPOSITORY");
