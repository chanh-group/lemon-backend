import { CALL_MEDIA, CALL_REJECT_REASON, CALL_END_REQUEST_REASON } from "../constants.js";
import { z } from "zod";
import { vmsg } from "../../../utils/validation.js";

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
