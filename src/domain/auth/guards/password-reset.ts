import { Inject, Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import type { Request } from "express";
import {
  RATE_LIMITER,
  RATE_LIMIT_FORGOT_PASSWORD_RESET_IP_MAX,
  RATE_LIMIT_WINDOW_SECS,
  extractClientIp,
  type RateLimiter,
} from "../../../middleware/ratelimit.js";
import { BusinessError } from "../../../utils/errors/business.js";

@Injectable()
export class PasswordResetRateLimitGuard implements CanActivate {
  constructor(@Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Count requests that reach this route, including bodies rejected by its DTO pipe.
    const ip = extractClientIp(context.switchToHttp().getRequest<Request>());
    const allowed = await this.rateLimiter.checkIpLimit(
      "forgot-password-reset",
      ip,
      RATE_LIMIT_FORGOT_PASSWORD_RESET_IP_MAX,
      RATE_LIMIT_WINDOW_SECS,
    );
    if (!allowed) throw new BusinessError("TOO_MANY_REQUESTS");
    return true;
  }
}
