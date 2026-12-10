import type { Call, CallCleanupJob, GroupCallParticipant } from "../schema.js";
import type { CallParticipant } from "../types.js";
import type { CursorPage } from "../../shared.js";
import type { GroupCallSnapshotResponse } from "../dto/response.js";

export type GroupStatus = "GROUP_INIT" | "GROUP_ACTIVE" | "COMPLETED";
export type GroupCallRow = Call & { kind: "GROUP"; calleeId: null; status: GroupStatus };
export type GroupMember = GroupCallParticipant & {
  user: CallParticipant;
  membership: "ACTIVE" | "REVOKED";
};
export interface GroupCallData {
  call: GroupCallRow;
  caller: CallParticipant;
  participants: GroupMember[];
  placeholderMessageId: string;
  joinedCount: number;
  liveUserIds: string[];
  cardUserIds: string[];
  historyUserIds: string[];
}
export interface GroupTiming {
  now: Date;
  ownerInstanceId?: string;
}
export type GroupCommand =
  | { type: "join"; userId: string; attemptId: string; previousAttemptId: string | null }
  | {
      type: "media";
      userId: string;
      attemptId: string;
      state: "CONNECTED" | "RECONNECTING" | "DISCONNECTED";
    }
  | { type: "reject"; userId: string }
  | {
      type: "leave";
      userId: string;
      attemptId: string;
      reason: "USER_LEAVE" | "WINDOW_CLOSED";
    }
  | { type: "end"; userId: string; mode: "cancel" | "end" }
  | {
      type: "expire";
      phase: "ring" | "join" | "grace" | "duration";
      userId?: string;
      attemptId?: string;
    }
  | { type: "revoke"; userIds: readonly string[]; reason: "MEMBERSHIP_REVOKED" | "GROUP_DISBANDED" }
  | { type: "failure" };
export interface GroupChange {
  before: GroupCallData;
  after: GroupCallData;
  outcome: "CHANGED" | "UNCHANGED";
  command: GroupCommand | { type: "start" };
}
export interface GroupMembershipScope {
  timing: GroupTiming;
  changes: GroupChange[];
}
export interface GroupMembershipHandler {
  withMembershipChange<T>(
    conversationId: string,
    action: (scope: GroupMembershipScope) => Promise<T>,
  ): Promise<T>;
}
export interface GroupStartInput {
  id: string;
  conversationId: string;
  callerId: string;
  attemptId: string;
  media: "VOICE" | "VIDEO";
  now: Date;
  ownerInstanceId: string;
}
export interface GroupCallRepository {
  start(input: GroupStartInput): Promise<GroupCallData>;
  findByIds(callIds: readonly string[]): Promise<GroupCallData[]>;
  findRelevant(userId: string): Promise<GroupCallData[]>;
  mutate(callId: string, command: GroupCommand, timing: GroupTiming): Promise<GroupChange>;
  backfillReconnectDeadlines(): Promise<void>;
  claimCleanupJobs(leaseToken: string, callId?: string): Promise<CallCleanupJob[]>;
  settleCleanupJobs(leaseToken: string, completed: string[], failed: string[]): Promise<void>;
  findOrphaned(): Promise<GroupCallData[]>;
  renewLeases(ownerInstanceId: string): Promise<string[]>;
  hasBusyUsers(userIds: readonly string[], exceptCallId?: string): Promise<boolean>;
  history(
    userId: string,
    limit: number,
    cursor?: string,
    conversationId?: string,
  ): Promise<CursorPage<Call & { caller?: CallParticipant; callee?: CallParticipant }>>;
  hide(callId: string, userId: string): Promise<boolean>;
  hideAll(userId: string): Promise<boolean>;
}
export const GROUP_CALL_REPOSITORY = Symbol("GROUP_CALL_REPOSITORY");
export type GroupAcceptResponse = GroupCallSnapshotResponse & {
  livekit: { serverUrl: string; room: string; token: string };
};
