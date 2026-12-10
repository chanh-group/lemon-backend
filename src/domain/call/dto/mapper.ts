import type { CallWithUsers } from "../types.js";
import {
  groupCallSnapshotSchema,
  type DirectCallResponse,
  type GroupCallSnapshotResponse,
} from "./response.js";
import { SystemError } from "../../../utils/errors/system.js";

export function toCallResponse(call: CallWithUsers): DirectCallResponse {
  return {
    id: call.id,
    conversationId: call.conversationId,
    callerId: call.callerId,
    calleeId: call.calleeId,
    media: call.media,
    status: call.status,
    startedAt: call.startedAt,
    answeredAt: call.answeredAt,
    endedAt: call.endedAt,
    endReason: call.endReason,
    durationSecs: call.durationSecs ?? 0,
    ...(call.caller && { caller: call.caller }),
    ...(call.callee && { callee: call.callee }),
  };
}

export function toGroupCallSnapshotResponse(
  snapshot: GroupCallSnapshotResponse,
): GroupCallSnapshotResponse {
  const result = groupCallSnapshotSchema.safeParse(snapshot);
  if (!result.success) {
    throw new SystemError("internal", "Invalid group call snapshot", { cause: result.error });
  }
  return result.data;
}
