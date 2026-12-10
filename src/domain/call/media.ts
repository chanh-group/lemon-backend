import { Injectable } from "@nestjs/common";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { get_env } from "../../helpers/index.js";
import { SystemError } from "../../utils/errors/system.js";
import { LIVEKIT_TOKEN_TTL_SECONDS } from "./constants.js";
import type { LiveKitConnectionDetails } from "./types.js";

function absent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (("status" in error && error.status === 404) || ("code" in error && error.code === "not_found"))
  );
}

@Injectable()
export class LiveKitMediaService {
  private client?: RoomServiceClient;

  private rooms(): RoomServiceClient {
    return (this.client ??= new RoomServiceClient(
      get_env("LIVEKIT_URL"),
      get_env("LIVEKIT_API_KEY"),
      get_env("LIVEKIT_API_SECRET"),
    ));
  }

  async token(callId: string, attemptId: string, name: string): Promise<LiveKitConnectionDetails> {
    try {
      const token = new AccessToken(get_env("LIVEKIT_API_KEY"), get_env("LIVEKIT_API_SECRET"), {
        identity: attemptId,
        name,
        ttl: LIVEKIT_TOKEN_TTL_SECONDS,
      });
      token.addGrant({
        roomJoin: true,
        room: callId,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      });
      return {
        serverUrl: get_env("LIVEKIT_PUBLIC_URL", get_env("LIVEKIT_URL")),
        room: callId,
        token: await token.toJwt(),
      };
    } catch (err) {
      throw new SystemError("unavailable", "LiveKit token issuance failed", { cause: err });
    }
  }

  async remove(callId: string, attemptId: string): Promise<void> {
    try {
      await this.rooms().removeParticipant(callId, attemptId);
    } catch (err) {
      if (!absent(err))
        throw new SystemError("unavailable", "LiveKit participant removal failed", { cause: err });
    }
  }

  async deleteRoom(callId: string): Promise<void> {
    try {
      await this.rooms().deleteRoom(callId);
    } catch (err) {
      if (!absent(err))
        throw new SystemError("unavailable", "LiveKit room deletion failed", { cause: err });
    }
  }
}
