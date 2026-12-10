import { SystemError } from "../../../utils/errors/system.js";
import {
  groupCallEventSchemas,
  type GroupCallEventName,
  type GroupCallEventPayloads,
} from "./response.js";

export function toGroupCallEventPayload<Event extends GroupCallEventName>(
  event: Event,
  payload: GroupCallEventPayloads[Event],
): GroupCallEventPayloads[Event] {
  const result = groupCallEventSchemas[event].safeParse(payload);
  if (!result.success) {
    throw new SystemError("internal", "Invalid group call event payload", { cause: result.error });
  }
  // The schema key and output type use the same event mapping.
  return result.data as GroupCallEventPayloads[Event];
}
