import { CALL_MEDIA, CALL_REJECT_REASON, CALL_END_REQUEST_REASON } from "../constants.js";
import { z } from "zod";
import { vmsg } from "../../../utils/validation.js";
import { GROUP_CALL_SYNC_MAX_IDS } from "../constants.js";

export const initiateCallSchema = z.object({
  conversationId: z.string().uuid(vmsg("VALIDATION_FORMAT")),
  media: z.enum(CALL_MEDIA),
});
export type InitiateCallDto = z.infer<typeof initiateCallSchema>;

export const rejectCallSchema = z.object({
  reason: z.enum(CALL_REJECT_REASON).optional(),
});
export type RejectCallDto = z.infer<typeof rejectCallSchema>;

export const endCallSchema = z.object({
  reason: z.enum(CALL_END_REQUEST_REASON).optional(),
});
export type EndCallDto = z.infer<typeof endCallSchema>;

const callIdSchema = z.uuid().transform((id) => id.toLowerCase());
export const groupJoinSchema = z.strictObject({
  joinAttemptId: callIdSchema,
  previousJoinAttemptId: callIdSchema.nullable(),
});
export const acceptCallSchema = groupJoinSchema.partial().default({});
export const groupLeaveSchema = z.strictObject({
  joinAttemptId: callIdSchema,
  reason: z.enum(["USER_LEAVE", "WINDOW_CLOSED"]).optional(),
});
export const groupTokenSchema = z.object({ joinAttemptId: callIdSchema });
export const syncCallIdsSchema = z
  .string()
  .default("")
  .transform((value) => (value ? value.split(",") : []))
  .pipe(z.array(callIdSchema).max(GROUP_CALL_SYNC_MAX_IDS));
export type GroupJoinDto = z.infer<typeof groupJoinSchema>;
export type AcceptCallDto = z.infer<typeof acceptCallSchema>;
export type GroupLeaveDto = z.infer<typeof groupLeaveSchema>;
