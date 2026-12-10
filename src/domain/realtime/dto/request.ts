import { z } from "zod";

// Identity and host claims cannot be supplied by the client.
export const callMediaStateSchema = z.strictObject({
  callId: z.uuid().transform((id) => id.toLowerCase()),
  joinAttemptId: z.uuid().transform((id) => id.toLowerCase()),
  connectionState: z.enum(["CONNECTED", "RECONNECTING", "DISCONNECTED"]),
});

export type CallMediaStateDto = z.infer<typeof callMediaStateSchema>;
