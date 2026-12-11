import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { z } from "zod";
import {
  RATE_LIMITER,
  assertMixedRateLimit,
  extractClientIp,
  type RateLimiter,
} from "../../middleware/ratelimit.js";
import { getAuthUser, parseCursorPage } from "../shared.js";
import { ok } from "../../utils/response.js";
import { RelationshipPgRepository } from "./relationship.pg.js";
import { RelationshipService } from "./relationship.service.js";
import { RELATIONSHIP_RATE_LIMIT } from "./constants.js";

export const unblockSchema = z.object({ expectedBlockId: z.string().uuid() }).strict();
type ContactRequest = { user?: unknown; ip?: string; socket?: { remoteAddress?: string | null } };

@Controller("friends")
export class RelationshipController {
  constructor(
    private readonly service: RelationshipService,
    private readonly repo: RelationshipPgRepository,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  private async actor(req: ContactRequest, mutation: boolean) {
    const actor = getAuthUser(req).id;
    const rule = mutation ? RELATIONSHIP_RATE_LIMIT.MUTATION : RELATIONSHIP_RATE_LIMIT.READ;
    await assertMixedRateLimit(
      this.limiter,
      rule.action,
      actor,
      extractClientIp(req),
      rule.userMax,
      rule.ipMax,
      RELATIONSHIP_RATE_LIMIT.WINDOW_SECS,
    );
    return actor;
  }

  @Get("blocked")
  async list(
    @Req() req: ContactRequest,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    const actor = await this.actor(req, false);
    const page = parseCursorPage(cursor, limit, undefined, undefined, { allowOpaque: true });
    return ok(await this.repo.listBlocked(actor, page.cursor, page.size));
  }

  @Get(":userId/relationship")
  async relationship(@Req() req: ContactRequest, @Param("userId", ParseUUIDPipe) userId: string) {
    return ok(await this.repo.snapshot(await this.actor(req, false), userId));
  }

  @Post(":userId/block")
  @HttpCode(200)
  async block(@Req() req: ContactRequest, @Param("userId", ParseUUIDPipe) userId: string) {
    return ok(await this.service.block(await this.actor(req, true), userId));
  }

  @Delete(":userId/block")
  @HttpCode(200)
  async unblock(
    @Req() req: ContactRequest,
    @Param("userId", ParseUUIDPipe) userId: string,
    @Body({ schema: unblockSchema }) dto: z.infer<typeof unblockSchema>,
  ) {
    return ok(await this.service.unblock(await this.actor(req, true), userId, dto.expectedBlockId));
  }
}
