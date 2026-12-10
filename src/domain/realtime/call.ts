import { Logger } from "@nestjs/common";
import type { Socket } from "socket.io";
import {
  assertMixedRateLimit,
  RATE_LIMIT_CALL_MEDIA_STATE_IP_MAX,
  RATE_LIMIT_CALL_MEDIA_STATE_USER_MAX,
  RATE_LIMIT_WINDOW_SECS,
  type RateLimiter,
} from "../../middleware/ratelimit.js";
import { BusinessError } from "../../utils/errors/business.js";
import { SystemError } from "../../utils/errors/system.js";
import { getLanguageFromHeader, hasTranslation, t } from "../../utils/i18n/index.js";
import { toGroupCallSnapshotResponse } from "../call/dto/mapper.js";
import { CALL_MEDIA_STATE_RATE_LIMIT_ACTION, SOCKET_UNKNOWN_IP } from "./constants.js";
import { callMediaStateSchema } from "./dto/request.js";
import type { CallMediaStateAck } from "./dto/response.js";
import type { GroupCallSocketContext, GroupCallSocketHandler } from "./types.js";

interface GroupCallSocketDependencies {
  resolveHandler(): GroupCallSocketHandler | undefined;
  isAvailable(): boolean;
  rateLimiter: RateLimiter;
}

/** Socket boundary only: the lifecycle port owns all business transitions, deadlines and room permissions. */
export class GroupCallSocketTransport {
  private readonly logger = new Logger(GroupCallSocketTransport.name);

  constructor(private readonly dependencies: GroupCallSocketDependencies) {}

  async handleMediaState(
    client: Socket,
    input: unknown,
    pending?: Promise<void>,
  ): Promise<CallMediaStateAck> {
    try {
      await pending;
      const context = this.context(client);
      if (!context || client.disconnected) throw new BusinessError("UNAUTHORIZED");
      if (!this.dependencies.isAvailable())
        throw new SystemError("unavailable", "Realtime unavailable");
      const parsed = callMediaStateSchema.safeParse(input);
      if (!parsed.success) throw new BusinessError("VALIDATION_ERROR");
      await assertMixedRateLimit(
        this.dependencies.rateLimiter,
        CALL_MEDIA_STATE_RATE_LIMIT_ACTION,
        context.userId,
        client.handshake.address || SOCKET_UNKNOWN_IP,
        RATE_LIMIT_CALL_MEDIA_STATE_USER_MAX,
        RATE_LIMIT_CALL_MEDIA_STATE_IP_MAX,
        RATE_LIMIT_WINDOW_SECS,
      );
      // Authentication/readiness can change while the limiter is doing I/O.
      if (client.disconnected) throw new BusinessError("UNAUTHORIZED");
      if (!this.dependencies.isAvailable())
        throw new SystemError("unavailable", "Realtime unavailable");
      const handler = this.dependencies.resolveHandler();
      if (!handler) throw new SystemError("unavailable", "Group call lifecycle unavailable");
      const snapshot = await handler.handleMediaState(context, parsed.data);
      if (snapshot.callId !== parsed.data.callId)
        throw new SystemError("internal", "Group call snapshot does not match the requested call");
      return { ok: true, data: { call: toGroupCallSnapshotResponse(snapshot) } };
    } catch (err) {
      return this.errorAck(client, err);
    }
  }

  async handleSocketConnected(client: Socket): Promise<void> {
    if (!client.disconnected) await this.notifyLifecycle(client, "handleSocketConnected");
  }

  async handleSocketDisconnected(client: Socket): Promise<void> {
    await this.notifyLifecycle(client, "handleSocketDisconnected");
  }

  private context(client: Socket): GroupCallSocketContext | undefined {
    const userId: unknown = client.data?.userId;
    if (typeof userId !== "string" || !userId || !client.id) return undefined;
    return { userId, socketId: client.id };
  }

  private async notifyLifecycle(
    client: Socket,
    method: "handleSocketConnected" | "handleSocketDisconnected",
  ): Promise<void> {
    const context = this.context(client);
    if (!context) return;
    try {
      await this.dependencies.resolveHandler()?.[method](context);
    } catch (err) {
      this.logger.error("Group call socket lifecycle notification failed", { err, method });
    }
  }

  private errorAck(client: Socket, err: unknown): CallMediaStateAck {
    const header = client.handshake.headers["accept-language"];
    const lang = getLanguageFromHeader(Array.isArray(header) ? header[0] : header);
    if (err instanceof BusinessError) {
      const message = hasTranslation(err.code)
        ? t(err.code, lang, err.params)
        : t("BAD_REQUEST", lang);
      return { ok: false, error: { code: err.code, message } };
    }
    this.logger.error("Group call media state failed", { err });
    return { ok: false, error: { code: "UNAVAILABLE", message: t("SERVICE_UNAVAILABLE", lang) } };
  }
}
