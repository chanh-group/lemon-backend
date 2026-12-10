import * as crypto from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import * as argon2 from "argon2";
import { v7 as uuidv7 } from "uuid";
import {
  MAX_SESSIONS_PER_USER,
  REFRESH_TOKEN_EXPIRATION,
  REFRESH_TOKEN_KEY_PREFIX,
  SESSION_KEY_PREFIX,
  USER_CACHE_KEY_PREFIX,
} from "../../utils/cache/constants.js";
import * as otp from "../../utils/otp.js";
import { CacheError } from "../../utils/cache/error.js";
import { CACHE_STORE, type CacheStore } from "../../utils/cache/store.js";
import { RotationOutcome } from "../../utils/cache/types.js";
import { BusinessError } from "../../utils/errors/business.js";
import { SystemError } from "../../utils/errors/system.js";
import { mapUniqueViolation } from "../../utils/errors/pg.js";
import { MailService } from "../../utils/mail/service.js";
import { toUserResponse } from "../user/dto/mapper.js";
import type { UserResponseDto } from "../user/dto/response.js";
import { USER_REPOSITORY, type UserRepository } from "../user/repository.js";
import {
  ChangePasswordDto,
  ForgotPasswordOtpDto,
  ForgotPasswordResetDto,
  LoginDto,
  RequestOtpDto,
  SignupDto,
  VerifyOtpDto,
} from "./dto/request.js";
import { ARGON2_HASH_LENGTH, JWT_CONFIG, OTP_VALUE_MAX, OTP_VALUE_MIN } from "./constants.js";
import type { JwtConfig } from "./jwt.js";
import type { TokenPair } from "./types.js";
import { AUTH_SESSION_REPOSITORY, type AuthSessionRepository } from "./repository.js";

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(USER_REPOSITORY)
    private readonly userRepo: UserRepository,
    @Inject(CACHE_STORE)
    private readonly cacheStore: CacheStore,
    private readonly mailService: MailService,
    @Inject(JWT_CONFIG)
    private readonly jwt: JwtConfig,
    @Inject(AUTH_SESSION_REPOSITORY)
    private readonly sessions: AuthSessionRepository,
  ) {}

  async requestOtp(input: RequestOtpDto, lang: string): Promise<void> {
    const existingUser = await this.userRepo.findByEmail(input.email);
    if (existingUser) {
      this.logger.log("Registration OTP skipped for existing account", {
        action: "auth.request_otp_existing",
      });
      return;
    }

    const code = this.generateOtp();
    const key = otp.signupKey(input.email);

    try {
      await otp.store(this.cacheStore, key, code);
    } catch (err: unknown) {
      this.logger.error("Failed to store OTP in Redis", {
        action: "auth.request_otp_cache_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache SET failed", { cause: err });
    }

    await this.mailService.sendOtp({
      to: input.email,
      code,
      purpose: "signup",
      lang,
    });

    this.logger.log("Registration OTP requested", {
      action: "auth.request_otp",
    });
  }

  async verifyOtp(input: VerifyOtpDto): Promise<boolean> {
    const key = input.purpose === "signup" ? otp.signupKey(input.email) : otp.resetKey(input.email);

    try {
      await otp.check(this.cacheStore, key, input.otp);
      return true;
    } catch (err: unknown) {
      if (err instanceof BusinessError) {
        throw err;
      }
      this.logger.error("Redis error while checking OTP", {
        action: "auth.verify_otp_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CHECK_OTP failed", { cause: err });
    }
  }

  async signup(input: SignupDto): Promise<UserResponseDto> {
    const otpKey = otp.signupKey(input.email);

    try {
      await otp.check(this.cacheStore, otpKey, input.otp);
    } catch (err: unknown) {
      if (err instanceof BusinessError) {
        throw err;
      }
      this.logger.error("Redis error during signup OTP verification", {
        action: "auth.signup_otp_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CHECK_OTP failed", { cause: err });
    }

    const [existingEmail, existingUsername] = await Promise.all([
      this.userRepo.findByEmail(input.email),
      this.userRepo.findByUsername(input.username),
    ]);

    if (existingEmail) {
      throw new BusinessError("USER_ALREADY_EXISTS");
    }

    if (existingUsername) {
      throw new BusinessError("USERNAME_TAKEN");
    }

    const passwordHash = await this.hashPassword(input.password);
    await otp.check(this.cacheStore, otpKey, input.otp, true).catch((err: unknown): never => {
      if (err instanceof BusinessError) throw err;
      this.logger.error("Redis error consuming signup OTP", {
        action: "auth.signup_consume_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CHECK_OTP failed", { cause: err });
    });

    try {
      const createdUser = await this.userRepo.create({
        email: input.email,
        username: input.username,
        fullName: input.fullName,
        passwordHash,
        emailVerifiedAt: new Date(),
        isActive: true,
      });

      this.logger.log("User successfully signed up", {
        action: "auth.signed_up",
        userId: createdUser.id,
      });

      return toUserResponse(createdUser);
    } catch (err: unknown) {
      if (err instanceof BusinessError || err instanceof SystemError) {
        throw err;
      }
      const mapped = mapUniqueViolation(err, [
        ["email", input.email],
        ["username", input.username],
      ]);
      if (mapped !== err) {
        throw mapped;
      }
      throw err;
    }
  }

  async login(input: LoginDto): Promise<{ tokens: TokenPair; user: UserResponseDto }> {
    const user = await this.userRepo.findByIdentifier(input.identifier);
    if (!user || !user.passwordHash) {
      throw new BusinessError("INVALID_CREDENTIALS");
    }

    const isMatch = await this.verifyPassword(user.passwordHash, input.password);
    if (!isMatch) {
      throw new BusinessError("INVALID_CREDENTIALS");
    }

    if (!user.isActive) {
      throw new BusinessError("FORBIDDEN");
    }

    if (!user.emailVerifiedAt) {
      throw new BusinessError("EMAIL_NOT_VERIFIED");
    }

    const jti = uuidv7();
    const sid = uuidv7();
    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAccessToken(user.id, user.authVersion, sid),
      this.jwt.signRefreshToken(user.id, jti, user.authVersion, sid),
    ]);
    try {
      const created = await this.sessions.create(
        user.id,
        sid,
        new Date(Date.now() + REFRESH_TOKEN_EXPIRATION * 1000),
        user.authVersion,
      );
      if (!created) throw new BusinessError("INVALID_SESSION");
    } catch (err) {
      if (err instanceof BusinessError) throw err;
      throw new SystemError("database", "Session creation failed", { cause: err });
    }

    try {
      await this.cacheStore.createRefreshSession({
        key: `${REFRESH_TOKEN_KEY_PREFIX}${user.id}:${user.authVersion}:${jti}`,
        sessionKey: `${SESSION_KEY_PREFIX}${user.id}:${user.authVersion}`,
        subject: user.id,
        jti: `${user.id}:${user.authVersion}:${jti}`,
        ttlSecs: REFRESH_TOKEN_EXPIRATION,
        maxSessions: MAX_SESSIONS_PER_USER,
      });
    } catch (err: unknown) {
      await this.cleanupUnissued(user.id, sid, user.authVersion, jti);
      this.logger.error("Failed to store refresh session in Redis", {
        action: "auth.login_session_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CREATE_SESSION failed", { cause: err });
    }

    try {
      const loginState = await this.sessions.findAuthState(user.id, sid);
      if (
        !loginState?.isActive ||
        !loginState.sessionActive ||
        loginState.authVersion !== user.authVersion
      ) {
        throw new BusinessError("INVALID_SESSION");
      }
    } catch (err) {
      await this.cleanupUnissued(user.id, sid, user.authVersion, jti);
      if (err instanceof BusinessError) throw err;
      throw new SystemError("database", "Session verification failed", { cause: err });
    }

    this.logger.log("User successfully logged in", {
      action: "auth.logged_in",
      userId: user.id,
    });

    return {
      tokens: { accessToken, refreshToken },
      user: toUserResponse(user),
    };
  }

  async refreshToken(rawRefreshToken: string): Promise<TokenPair> {
    if (!rawRefreshToken) {
      throw new BusinessError("INVALID_SESSION");
    }

    const payload = await this.jwt.verifyRefreshToken(rawRefreshToken);

    let state: Awaited<ReturnType<AuthSessionRepository["findAuthState"]>>;
    try {
      state = await this.sessions.findAuthState(payload.sub, payload.sid);
    } catch (err) {
      throw new SystemError("database", "Session verification failed", { cause: err });
    }
    if (
      !state ||
      !state.isActive ||
      !state.sessionActive ||
      state.authVersion !== payload.authVersion
    ) {
      throw new BusinessError("INVALID_SESSION");
    }

    const userId = payload.sub;
    const oldJti = payload.jti;
    const newJti = uuidv7();
    const scopedOldJti = `${userId}:${payload.authVersion}:${oldJti}`;
    const scopedNewJti = `${userId}:${payload.authVersion}:${newJti}`;

    const [newAccessToken, newRefreshToken] = await Promise.all([
      this.jwt.signAccessToken(userId, payload.authVersion, payload.sid),
      this.jwt.signRefreshToken(userId, newJti, payload.authVersion, payload.sid),
    ]);

    try {
      const outcome = await this.cacheStore.rotateRefreshToken({
        oldKey: `${REFRESH_TOKEN_KEY_PREFIX}${scopedOldJti}`,
        newKey: `${REFRESH_TOKEN_KEY_PREFIX}${scopedNewJti}`,
        sessionKey: `${SESSION_KEY_PREFIX}${userId}:${payload.authVersion}`,
        subject: userId,
        oldJti: scopedOldJti,
        newJti: scopedNewJti,
        ttlSecs: REFRESH_TOKEN_EXPIRATION,
      });

      if (outcome === RotationOutcome.Stale) {
        this.logger.warn("Replay attack detected during refresh rotation", {
          action: "auth.refresh_stale",
          userId,
          oldJti,
        });
        await this.revokeFamily(userId, payload.authVersion);
        throw new BusinessError("INVALID_SESSION");
      }
    } catch (err: unknown) {
      if (err instanceof BusinessError || err instanceof SystemError) {
        throw err;
      }
      this.logger.error("Redis error during refresh token rotation", {
        action: "auth.rotate_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache ROTATE failed", { cause: err });
    }

    let extended: boolean;
    try {
      extended = await this.sessions.extend(
        userId,
        payload.sid,
        new Date(Date.now() + REFRESH_TOKEN_EXPIRATION * 1000),
      );
    } catch (err) {
      await this.cleanupUnissued(userId, payload.sid, payload.authVersion, newJti);
      throw new SystemError("database", "Session extension failed", { cause: err });
    }
    try {
      if (!extended) throw new BusinessError("INVALID_SESSION");
      const finalState = await this.sessions.findAuthState(userId, payload.sid);
      if (
        !finalState?.isActive ||
        !finalState.sessionActive ||
        finalState.authVersion !== payload.authVersion
      ) {
        throw new BusinessError("INVALID_SESSION");
      }
    } catch (err) {
      await this.cleanupUnissued(userId, payload.sid, payload.authVersion, newJti);
      if (err instanceof BusinessError) throw err;
      throw new SystemError("database", "Session verification failed", { cause: err });
    }
    this.logger.log("Refresh token rotated successfully", { action: "auth.refreshed", userId });
    return { accessToken: newAccessToken, refreshToken: newRefreshToken };
  }

  async logout(rawRefreshToken?: string): Promise<void> {
    if (!rawRefreshToken) {
      return;
    }

    let payload: Awaited<ReturnType<JwtConfig["verifyRefreshToken"]>>;
    try {
      payload = await this.jwt.verifyRefreshToken(rawRefreshToken);
    } catch (err) {
      if (err instanceof BusinessError) return;
      throw err;
    }
    try {
      await this.sessions.revoke(payload.sub, payload.sid);
    } catch (err) {
      throw new SystemError("database", "Session revocation failed", { cause: err });
    }
    try {
      await this.cacheStore.revokeRefreshSession({
        key: `${REFRESH_TOKEN_KEY_PREFIX}${payload.sub}:${payload.authVersion}:${payload.jti}`,
        sessionKey: `${SESSION_KEY_PREFIX}${payload.sub}:${payload.authVersion}`,
        jti: `${payload.sub}:${payload.authVersion}:${payload.jti}`,
        ttlSecs: REFRESH_TOKEN_EXPIRATION,
      });

      await this.cacheStore.delete(`${USER_CACHE_KEY_PREFIX}${payload.sub}`);

      this.logger.log("Session revoked on logout", {
        action: "auth.logged_out",
        userId: payload.sub,
      });
    } catch (err: unknown) {
      if (err instanceof CacheError) {
        this.logger.error("Redis failure during session revocation", {
          action: "auth.logout_cache_error",
          err: String(err),
        });
        throw new SystemError("unavailable", "cache REVOKE failed", { cause: err });
      }
      throw err;
    }
  }

  async forgotPasswordOtp(input: ForgotPasswordOtpDto, lang: string): Promise<void> {
    const user = await this.userRepo.findByEmail(input.email);
    if (!user) {
      this.logger.log("Forgot password OTP requested for non-existent email (anti-enumeration)", {
        action: "auth.forgot_otp_skipped",
      });
      return;
    }

    const code = this.generateOtp();
    const key = otp.resetKey(input.email);

    try {
      await otp.store(this.cacheStore, key, code);
    } catch (err: unknown) {
      this.logger.error("Failed to store forgot password OTP in Redis", {
        action: "auth.forgot_otp_cache_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache SET failed", { cause: err });
    }

    await this.mailService.sendOtp({
      to: input.email,
      code,
      purpose: "reset",
      lang,
    });

    this.logger.log("Forgot password OTP sent", {
      action: "auth.forgot_otp_sent",
    });
  }

  async forgotPasswordReset(input: ForgotPasswordResetDto): Promise<void> {
    const key = otp.resetKey(input.email);

    try {
      await otp.check(this.cacheStore, key, input.otp);
    } catch (err: unknown) {
      if (err instanceof BusinessError) {
        throw err;
      }
      this.logger.error("Redis error checking forgot password OTP", {
        action: "auth.forgot_reset_otp_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CHECK_OTP failed", { cause: err });
    }

    const user = await this.userRepo.findByEmail(input.email);
    if (!user) {
      throw new BusinessError("USER_NOT_FOUND");
    }

    const newHash = await this.hashPassword(input.newPassword);
    await otp.check(this.cacheStore, key, input.otp, true).catch((err: unknown): never => {
      if (err instanceof BusinessError) throw err;
      this.logger.error("Redis error consuming forgot password OTP", {
        action: "auth.forgot_reset_consume_error",
        err: String(err),
      });
      throw new SystemError("unavailable", "cache CHECK_OTP failed", { cause: err });
    });
    const oldVersion = await this.userRepo.updatePasswordHash(user.id, newHash);
    if (oldVersion === null) {
      throw new BusinessError("USER_NOT_FOUND");
    }
    await this.revokeVersionFamily(user.id, oldVersion);

    this.logger.log("Password reset successfully", {
      action: "auth.password_reset",
      userId: user.id,
    });
  }

  async changePassword(userId: string, input: ChangePasswordDto): Promise<void> {
    const user = await this.userRepo.findPasswordById(userId);
    if (!user) {
      throw new BusinessError("USER_NOT_FOUND");
    }

    if (!user.passwordHash) {
      throw new BusinessError("INVALID_OLD_PASSWORD");
    }

    const isMatch = await this.verifyPassword(user.passwordHash, input.oldPassword);
    if (!isMatch) {
      throw new BusinessError("INVALID_OLD_PASSWORD");
    }

    const newHash = await this.hashPassword(input.newPassword);
    const oldVersion = await this.userRepo.updatePasswordHash(userId, newHash, user.passwordHash);
    if (oldVersion === null) throw new BusinessError("INVALID_OLD_PASSWORD");
    await this.revokeVersionFamily(userId, oldVersion);

    this.logger.log("Password changed successfully and sessions revoked", {
      action: "auth.password_changed",
      userId,
    });
  }

  private async cleanupUnissued(
    userId: string,
    sid: string,
    version: number,
    jti: string,
  ): Promise<void> {
    const scopedJti = `${userId}:${version}:${jti}`;
    const results = await Promise.allSettled([
      this.sessions.revoke(userId, sid),
      this.cacheStore.revokeRefreshSession({
        key: `${REFRESH_TOKEN_KEY_PREFIX}${scopedJti}`,
        sessionKey: `${SESSION_KEY_PREFIX}${userId}:${version}`,
        jti: scopedJti,
        ttlSecs: REFRESH_TOKEN_EXPIRATION,
      }),
    ]);
    for (const result of results) {
      if (result.status === "rejected")
        this.logger.error("Failed to clean up unissued session", { err: result.reason });
    }
  }

  private async revokeVersionFamily(userId: string, version: number): Promise<void> {
    try {
      const sessionKey = `${SESSION_KEY_PREFIX}${userId}:${version}`;
      await this.cacheStore.revokeRefreshFamily(sessionKey, [`${USER_CACHE_KEY_PREFIX}${userId}`]);
    } catch (err: unknown) {
      this.logger.error("Failed to revoke session family in Redis", {
        action: "auth.revoke_family_error",
        userId,
        err: String(err),
      });
      throw new SystemError("unavailable", "cache DELETE_MANY failed", { cause: err });
    }
  }

  async revokeFamily(userId: string, authVersion: number): Promise<void> {
    try {
      await this.sessions.revokeVersion(userId, authVersion);
    } catch (err) {
      throw new SystemError("database", "Session family revocation failed", { cause: err });
    }
    await this.revokeVersionFamily(userId, authVersion);
  }

  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      hashLength: ARGON2_HASH_LENGTH,
    });
  }

  async verifyPassword(hash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  private generateOtp(): string {
    return crypto.randomInt(OTP_VALUE_MIN, OTP_VALUE_MAX).toString();
  }
}
