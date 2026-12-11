import { Controller, Get, Header, Headers, Injectable, Query } from "@nestjs/common";
import { TokenVerifier } from "livekit-server-sdk";
import { z } from "zod";
import { get_env } from "../../helpers/index.js";
import { Public } from "../../utils/decorators.js";
import { SystemError } from "../../utils/errors/system.js";
import { BusinessError } from "../../utils/errors/business.js";
import { DirectCallAccessPgRepository } from "./access.pg.js";
import { CallPgRepository } from "./pg.js";
import { GroupCallService } from "./group/service.js";

@Injectable()
export class MediaAdmissionService {
  constructor(
    private readonly directAccess: DirectCallAccessPgRepository,
    private readonly calls: CallPgRepository,
    private readonly groups: GroupCallService,
  ) {}

  async authorize(token: string): Promise<void> {
    let room: string, identity: string;
    let verifier: TokenVerifier;
    try {
      verifier = new TokenVerifier(get_env("LIVEKIT_API_KEY"), get_env("LIVEKIT_API_SECRET"));
    } catch (err) {
      throw new SystemError("unavailable", "Media admission configuration unavailable", {
        cause: err,
      });
    }
    try {
      const claims = await verifier.verify(token, 0);
      room = z.uuid().parse(claims.video?.room);
      identity = z.uuid().parse(claims.sub);
      if (claims.video?.roomJoin !== true) throw new BusinessError("UNAUTHORIZED");
    } catch {
      throw new BusinessError("UNAUTHORIZED");
    }
    const direct = await this.calls.findById(room);
    if (direct) await this.directAccess.authorizeToken(identity, room, async () => undefined);
    else await this.groups.authorizeMediaIdentity(room, identity);
  }
}

@Controller("calls/media-admission")
export class MediaAdmissionController {
  constructor(private readonly admission: MediaAdmissionService) {}

  /** Public only to the Lemon access-token guard; every request verifies a LiveKit JWT. */
  @Public()
  @Get()
  @Header("Cache-Control", "no-store")
  async authorize(
    @Query("access_token") token?: string,
    @Headers("authorization") authorization?: string,
  ): Promise<void> {
    const value =
      token ?? (authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined);
    if (!value) throw new BusinessError("UNAUTHORIZED");
    await this.admission.authorize(value);
  }
}
