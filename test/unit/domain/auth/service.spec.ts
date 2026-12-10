import * as argon2 from "argon2";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { AuthService } from "../../../../src/domain/auth/service.js";
import { JwtConfig } from "../../../../src/domain/auth/jwt.js";
import type { User } from "../../../../src/domain/user/schema.js";
import { OTP_KEY_PREFIX } from "../../../../src/utils/cache/constants.js";
import { CacheError } from "../../../../src/utils/cache/error.js";
import { resetOtpKey, signupOtpKey } from "../../../../src/utils/cache/keys.js";
import { MemoryCacheService } from "../../../../src/utils/cache/memory.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";
import { SystemError } from "../../../../src/utils/errors/system.js";
import type { AuthSessionRepository } from "../../../../src/domain/auth/repository.js";

type MockUserRepo = {
  findPasswordById: ReturnType<typeof vi.fn>;
  findByEmail: ReturnType<typeof vi.fn>;
  findByUsername: ReturnType<typeof vi.fn>;
  findByIdentifier: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  updatePasswordHash: ReturnType<typeof vi.fn>;
  updateProfile: ReturnType<typeof vi.fn>;
  updateLastSeen: ReturnType<typeof vi.fn>;
  softDelete: ReturnType<typeof vi.fn>;
};

type MockMailService = {
  sendOtp: ReturnType<typeof vi.fn>;
  sendRaw: ReturnType<typeof vi.fn>;
  getQueueSize: ReturnType<typeof vi.fn>;
  onModuleDestroy: ReturnType<typeof vi.fn>;
};

async function expectBusinessError(
  promise: Promise<unknown>,
  code: BusinessError["code"],
): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(BusinessError);
  expect((error as BusinessError).code).toBe(code);
}

async function expectSystemUnavailable(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(SystemError);
  expect((error as SystemError).kind).toBe("unavailable");
}

describe("AuthService", () => {
  const originalEnv = process.env;
  const mockSecret = "super_secret_jwt_key_at_least_32_bytes_long_12345";
  let authService: AuthService;
  let cacheStore: MemoryCacheService;
  let mockUserRepo: MockUserRepo;
  let mockMailService: MockMailService;
  let sessions: AuthSessionRepository;
  let revokeAllMock: Mock<(userId: string) => Promise<void>>;

  const mockUser: User = {
    id: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
    email: "lemon@example.com",
    passwordHash: "",
    authVersion: 0,
    googleId: null,
    username: "lemon_user",
    fullName: "Nguyen Van Lemon",
    avatarUrl: null,
    bio: null,
    phone: null,
    emailVerifiedAt: new Date(),
    lastSeenAt: null,
    isActive: true,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      JWT_SECRET: mockSecret,
      JWT_ISSUER: "lemon-chat",
      JWT_AUDIENCE: "lemon-chat-client",
    };

    cacheStore = new MemoryCacheService();
    const active = new Map<string, string>();
    revokeAllMock = vi.fn(async (userId: string) => {
      for (const [id, owner] of active) if (owner === userId) active.delete(id);
    });
    sessions = {
      create: vi.fn(async (userId, sessionId) => {
        active.set(sessionId, userId);
        return true;
      }),
      isActive: vi.fn(async (userId, sessionId) => active.get(sessionId) === userId),
      findAuthState: vi.fn(async (userId, sessionId) => ({
        isActive: true,
        authVersion: 0,
        sessionActive: active.get(sessionId) === userId,
      })),
      extend: vi.fn(async (userId, sessionId) => active.get(sessionId) === userId),
      revoke: vi.fn(async (userId, sessionId) => {
        if (active.get(sessionId) === userId) active.delete(sessionId);
      }),
      revokeAll: revokeAllMock,
      revokeVersion: vi.fn(async (userId) => {
        await revokeAllMock(userId);
        return true;
      }),
      purgeExpired: vi.fn().mockResolvedValue(0),
    };

    mockUserRepo = {
      findPasswordById: vi.fn().mockResolvedValue(mockUser),
      findByEmail: vi.fn(),
      findByUsername: vi.fn(),
      findByIdentifier: vi.fn(),
      create: vi.fn(),
      updatePasswordHash: vi.fn().mockResolvedValue(true),
      updateProfile: vi.fn(),
      updateLastSeen: vi.fn(),
      softDelete: vi.fn(),
    };

    mockMailService = {
      sendOtp: vi.fn().mockResolvedValue(undefined),
      sendRaw: vi.fn().mockResolvedValue(undefined),
      getQueueSize: vi.fn().mockReturnValue(0),
      onModuleDestroy: vi.fn().mockResolvedValue(undefined),
    };

    const hash = await argon2.hash("MatKhau#123", { type: argon2.argon2id });
    mockUser.passwordHash = hash;

    authService = new AuthService(
      mockUserRepo as never,
      cacheStore,
      mockMailService as never,
      JwtConfig.from_env(),
      sessions,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("requestOtp", () => {
    it("returns success without issuing an OTP when email already exists", async () => {
      mockUserRepo.findByEmail.mockResolvedValueOnce(mockUser);

      await expect(
        authService.requestOtp({ email: "lemon@example.com" }, "vi"),
      ).resolves.toBeUndefined();
      expect(mockMailService.sendOtp).not.toHaveBeenCalled();
    });

    it("stores OTP in cache and enqueues mail when email does not exist", async () => {
      mockUserRepo.findByEmail.mockResolvedValueOnce(null);

      await authService.requestOtp({ email: "newuser@example.com" }, "vi");

      const raw = await cacheStore.getRaw(`${OTP_KEY_PREFIX}newuser@example.com`);
      expect(raw).toBeDefined();
      expect(JSON.parse(raw as string)).toHaveProperty("code");

      expect(mockMailService.sendOtp).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "newuser@example.com",
          purpose: "signup",
          lang: "vi",
        }),
      );
    });

    it("fails closed with SystemError unavailable when the OTP cache write fails", async () => {
      mockUserRepo.findByEmail.mockResolvedValueOnce(null);
      vi.spyOn(cacheStore, "setRaw").mockRejectedValueOnce(new CacheError("SET"));

      await expectSystemUnavailable(authService.requestOtp({ email: "newuser@example.com" }, "vi"));
    });
  });

  describe("verifyOtp", () => {
    it("verifies a reset OTP in its own namespace and leaves it available for reset", async () => {
      const email = mockUser.email;
      const resetKey = resetOtpKey(email);
      const resetOtp = JSON.stringify({ code: "654321", attempts: 0 });
      const signupOtp = JSON.stringify({ code: "123456", attempts: 0 });
      await cacheStore.setRaw(resetKey, resetOtp, 120);
      await cacheStore.setRaw(signupOtpKey(email), signupOtp, 120);

      await expectBusinessError(
        authService.verifyOtp({ email, otp: "123456", purpose: "reset" }),
        "INVALID_OTP",
      );
      await expect(authService.verifyOtp({ email, otp: "654321", purpose: "reset" })).resolves.toBe(
        true,
      );
      expect(await cacheStore.getRaw(resetKey)).not.toBeNull();

      mockUserRepo.findByEmail.mockResolvedValueOnce(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValueOnce("reset-hash");
      await authService.forgotPasswordReset({
        email,
        otp: "654321",
        newPassword: "NewPassword123",
      });

      expect(await cacheStore.getRaw(resetKey)).toBeNull();
      expect(await cacheStore.getRaw(signupOtpKey(email))).toBe(signupOtp);
      expect(mockUserRepo.updatePasswordHash).toHaveBeenCalledWith(mockUser.id, "reset-hash");
      expect(revokeAllMock).not.toHaveBeenCalled();
    });

    it("returns true when OTP code matches", async () => {
      await cacheStore.setRaw(
        `${OTP_KEY_PREFIX}verify@example.com`,
        JSON.stringify({ code: "123456", attempts: 0 }),
        120,
      );

      const result = await authService.verifyOtp({
        email: "verify@example.com",
        otp: "123456",
        purpose: "signup",
      });

      expect(result).toBe(true);
    });

    it("throws BusinessError INVALID_OTP when OTP code is incorrect", async () => {
      await cacheStore.setRaw(
        `${OTP_KEY_PREFIX}verify@example.com`,
        JSON.stringify({ code: "123456", attempts: 0 }),
        120,
      );

      await expectBusinessError(
        authService.verifyOtp({
          email: "verify@example.com",
          otp: "000000",
          purpose: "signup",
        }),
        "INVALID_OTP",
      );
    });
  });

  describe("signup", () => {
    it("throws BusinessError INVALID_OTP when OTP is incorrect", async () => {
      await cacheStore.setRaw(
        `${OTP_KEY_PREFIX}signup@example.com`,
        JSON.stringify({ code: "123456", attempts: 0 }),
        120,
      );

      await expectBusinessError(
        authService.signup({
          email: "signup@example.com",
          fullName: "Test User",
          username: "test_user",
          password: "MatKhau#123",
          otp: "654321",
        }),
        "INVALID_OTP",
      );
    });

    it("creates user, hashes password with argon2id and consumes OTP on success", async () => {
      await cacheStore.setRaw(
        `${OTP_KEY_PREFIX}signup@example.com`,
        JSON.stringify({ code: "123456", attempts: 0 }),
        120,
      );

      mockUserRepo.findByEmail.mockResolvedValueOnce(null);
      mockUserRepo.findByUsername.mockResolvedValueOnce(null);
      mockUserRepo.create.mockResolvedValueOnce({
        ...mockUser,
        email: "signup@example.com",
        username: "signup_user",
      });

      const response = await authService.signup({
        email: "signup@example.com",
        fullName: "Signup User",
        username: "signup_user",
        password: "MatKhau#123",
        otp: "123456",
      });

      expect(response.email).toBe("signup@example.com");
      expect(mockUserRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          email: "signup@example.com",
          username: "signup_user",
        }),
      );

      // Verify OTP was consumed (deleted)
      const cached = await cacheStore.getRaw(`${OTP_KEY_PREFIX}signup@example.com`);
      expect(cached).toBeNull();
    });

    it("allows only one concurrent signup with the same OTP", async () => {
      await cacheStore.setRaw(
        `${OTP_KEY_PREFIX}signup@example.com`,
        JSON.stringify({ code: "123456", attempts: 0 }),
        120,
      );
      mockUserRepo.findByEmail.mockResolvedValue(null);
      mockUserRepo.findByUsername.mockResolvedValue(null);
      mockUserRepo.create.mockResolvedValue(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      const input = {
        email: "signup@example.com",
        fullName: "User",
        username: "user",
        password: "Password#123",
        otp: "123456",
      };

      const results = await Promise.allSettled([
        authService.signup(input),
        authService.signup(input),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((result) => result.status === "rejected");
      expect(failed).toMatchObject({ reason: { code: "INVALID_OTP" } });
      expect(mockUserRepo.create).toHaveBeenCalledOnce();
    });

    it("keeps the OTP when the username is already taken", async () => {
      const key = `${OTP_KEY_PREFIX}signup@example.com`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "123456", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(null);
      mockUserRepo.findByUsername.mockResolvedValue(mockUser);
      await expectBusinessError(
        authService.signup({
          email: "signup@example.com",
          fullName: "User",
          username: "user",
          password: "Password#123",
          otp: "123456",
        }),
        "USERNAME_TAKEN",
      );
      expect(await cacheStore.getRaw(key)).not.toBeNull();
    });

    it("does not delete a newly issued OTP after the account is created", async () => {
      const key = `${OTP_KEY_PREFIX}signup@example.com`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "123456", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(null);
      mockUserRepo.findByUsername.mockResolvedValue(null);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      mockUserRepo.create.mockImplementation(async () => {
        await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
        return mockUser;
      });

      await authService.signup({
        email: "signup@example.com",
        fullName: "User",
        username: "user",
        password: "Password#123",
        otp: "123456",
      });

      expect(await cacheStore.getRaw(key)).toContain("654321");
    });

    it("propagates a password hash failure as its original error", async () => {
      const key = `${OTP_KEY_PREFIX}signup@example.com`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "123456", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(null);
      mockUserRepo.findByUsername.mockResolvedValue(null);
      const hashError = new Error("argon2 failure");
      vi.spyOn(authService, "hashPassword").mockRejectedValueOnce(hashError);

      await expect(
        authService.signup({
          email: "signup@example.com",
          fullName: "User",
          username: "user",
          password: "Password#123",
          otp: "123456",
        }),
      ).rejects.toBe(hashError);
      expect(mockUserRepo.create).not.toHaveBeenCalled();
      expect(await cacheStore.getRaw(key)).not.toBeNull();
    });
  });

  describe("login", () => {
    it("throws BusinessError INVALID_CREDENTIALS when user is not found or has no password", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(null);

      await expectBusinessError(
        authService.login({ identifier: "unknown", password: "pwd" }),
        "INVALID_CREDENTIALS",
      );
    });

    it("throws BusinessError INVALID_CREDENTIALS when password does not match", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);

      await expectBusinessError(
        authService.login({ identifier: "lemon_user", password: "WrongPassword#123" }),
        "INVALID_CREDENTIALS",
      );
    });

    it("throws BusinessError FORBIDDEN when account is inactive", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce({
        ...mockUser,
        isActive: false,
      });

      await expectBusinessError(
        authService.login({ identifier: "lemon_user", password: "MatKhau#123" }),
        "FORBIDDEN",
      );
    });

    it("throws BusinessError EMAIL_NOT_VERIFIED when email is not verified", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce({
        ...mockUser,
        emailVerifiedAt: null,
      });

      await expectBusinessError(
        authService.login({ identifier: "lemon_user", password: "MatKhau#123" }),
        "EMAIL_NOT_VERIFIED",
      );
    });

    it("successfully creates tokens and user response on valid credentials", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);

      const result = await authService.login({
        identifier: "lemon_user",
        password: "MatKhau#123",
      });

      expect(result.tokens.accessToken).toBeDefined();
      expect(result.tokens.refreshToken).toBeDefined();
      expect(result.user.email).toBe(mockUser.email);
    });

    it("fails closed with SystemError unavailable when the refresh session cannot be stored", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);
      vi.spyOn(cacheStore, "createRefreshSession").mockRejectedValueOnce(
        new CacheError("CREATE_REFRESH_SESSION"),
      );

      await expectSystemUnavailable(
        authService.login({ identifier: "lemon_user", password: "MatKhau#123" }),
      );
    });
  });

  describe("refreshToken", () => {
    it("does not issue a refresh after logout wins the session race", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);
      const login = await authService.login({ identifier: "lemon_user", password: "MatKhau#123" });
      const extend = sessions.extend.bind(sessions);
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(sessions, "extend").mockImplementationOnce(async (...args) => {
        entered();
        await resume;
        return extend(...args);
      });

      const pending = authService.refreshToken(login.tokens.refreshToken);
      await started;
      await authService.logout(login.tokens.refreshToken);
      release();
      await expectBusinessError(pending, "INVALID_SESSION");
    });

    it("throws BusinessError INVALID_SESSION on invalid token", async () => {
      await expectBusinessError(
        authService.refreshToken("invalid.refresh.token"),
        "INVALID_SESSION",
      );
    });

    it("successfully rotates refresh token and returns new pair", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);
      const loginResult = await authService.login({
        identifier: "lemon_user",
        password: "MatKhau#123",
      });

      const refreshResult = await authService.refreshToken(loginResult.tokens.refreshToken);

      expect(refreshResult.accessToken).toBeDefined();
      expect(refreshResult.refreshToken).toBeDefined();
      expect(refreshResult.refreshToken).not.toBe(loginResult.tokens.refreshToken);
    });

    it("detects replay attack when old rotated token is reused and revokes family", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);
      const loginResult = await authService.login({
        identifier: "lemon_user",
        password: "MatKhau#123",
      });

      const oldRefreshToken = loginResult.tokens.refreshToken;

      // First rotation succeeds
      await authService.refreshToken(oldRefreshToken);

      // Replaying the old token must fail with BusinessError INVALID_SESSION
      await expectBusinessError(authService.refreshToken(oldRefreshToken), "INVALID_SESSION");
    });
  });

  describe("logout", () => {
    it("safely resolves even without token or with invalid token", async () => {
      await expect(authService.logout(undefined)).resolves.toBeUndefined();
      await expect(authService.logout("invalid-token")).resolves.toBeUndefined();
    });

    it("revokes session on valid refresh token", async () => {
      mockUserRepo.findByIdentifier.mockResolvedValueOnce(mockUser);
      const loginResult = await authService.login({
        identifier: "lemon_user",
        password: "MatKhau#123",
      });

      await authService.logout(loginResult.tokens.refreshToken);

      // Trying to refresh after logout should fail
      await expectBusinessError(
        authService.refreshToken(loginResult.tokens.refreshToken),
        "INVALID_SESSION",
      );
    });
  });

  describe("forgotPasswordOtp & forgotPasswordReset", () => {
    it("does not throw when email is not found (anti-enumeration)", async () => {
      mockUserRepo.findByEmail.mockResolvedValueOnce(null);

      await expect(
        authService.forgotPasswordOtp({ email: "unknown@example.com" }, "vi"),
      ).resolves.toBeUndefined();

      expect(mockMailService.sendOtp).not.toHaveBeenCalled();
    });

    it("sends OTP when email exists", async () => {
      mockUserRepo.findByEmail.mockResolvedValueOnce(mockUser);

      await authService.forgotPasswordOtp({ email: mockUser.email }, "vi");

      expect(mockMailService.sendOtp).toHaveBeenCalledWith(
        expect.objectContaining({
          to: mockUser.email,
          purpose: "reset",
          lang: "vi",
        }),
      );
    });

    it("replaces a reset OTP and clears its previous failed attempts when requested again", async () => {
      const email = mockUser.email;
      const previousCode = "000000";
      const key = resetOtpKey(email);
      await cacheStore.setRaw(key, JSON.stringify({ code: previousCode, attempts: 4 }), 120);
      mockUserRepo.findByEmail.mockResolvedValueOnce(mockUser);

      await authService.forgotPasswordOtp({ email }, "vi");

      const data = JSON.parse((await cacheStore.getRaw(key)) ?? "{}") as {
        code: string;
        attempts: number;
      };
      expect(data).toEqual({ code: expect.stringMatching(/^\d{6}$/), attempts: 0 });
      expect(mockMailService.sendOtp).toHaveBeenCalledWith({
        to: email,
        code: data.code,
        purpose: "reset",
        lang: "vi",
      });
      await expectBusinessError(
        authService.verifyOtp({ email, otp: previousCode, purpose: "reset" }),
        "INVALID_OTP",
      );
      await expect(
        authService.verifyOtp({ email, otp: data.code, purpose: "reset" }),
      ).resolves.toBe(true);
    });

    it("resets password, revokes the old session family, and keeps a concurrent login", async () => {
      // Store forgot OTP in cache
      await cacheStore.setRaw(
        `forgot_otp:${mockUser.email}`,
        JSON.stringify({ code: "654321", attempts: 0 }),
        120,
      );

      mockUserRepo.findByEmail.mockResolvedValueOnce(mockUser);
      const cleanup = vi.spyOn(cacheStore, "revokeRefreshFamily");
      mockUserRepo.updatePasswordHash.mockImplementationOnce(async () => {
        await sessions.create(mockUser.id, "new-session", new Date(), 0);
        return 0;
      });

      await authService.forgotPasswordReset({
        email: mockUser.email,
        otp: "654321",
        newPassword: "NewMatKhau#456",
      });

      expect(mockUserRepo.updatePasswordHash).toHaveBeenCalledWith(mockUser.id, expect.any(String));
      expect(revokeAllMock).not.toHaveBeenCalled();
      expect(await sessions.isActive(mockUser.id, "new-session")).toBe(true);
      expect(cleanup).toHaveBeenCalledOnce();
    });

    it("updates the password only once when reset requests use the same OTP", async () => {
      const key = `forgot_otp:${mockUser.email}`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      const input = { email: mockUser.email, otp: "654321", newPassword: "NewMatKhau#456" };

      const results = await Promise.allSettled([
        authService.forgotPasswordReset(input),
        authService.forgotPasswordReset(input),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "INVALID_OTP" },
      });
      expect(mockUserRepo.updatePasswordHash).toHaveBeenCalledOnce();
    });

    it("does not delete a new reset OTP issued while updating the password", async () => {
      const key = `forgot_otp:${mockUser.email}`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      mockUserRepo.updatePasswordHash.mockImplementation(async () => {
        await cacheStore.setRaw(key, JSON.stringify({ code: "123456", attempts: 0 }), 120);
        return 0;
      });

      await authService.forgotPasswordReset({
        email: mockUser.email,
        otp: "654321",
        newPassword: "NewMatKhau#456",
      });

      expect(await cacheStore.getRaw(key)).toContain("123456");
    });

    it("keeps the reset OTP if finding the user fails", async () => {
      const key = `forgot_otp:${mockUser.email}`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
      const dbError = new Error("database unavailable");
      mockUserRepo.findByEmail.mockRejectedValue(dbError);

      await expect(
        authService.forgotPasswordReset({
          email: mockUser.email,
          otp: "654321",
          newPassword: "NewMatKhau#456",
        }),
      ).rejects.toBe(dbError);
      expect(await cacheStore.getRaw(key)).not.toBeNull();
    });

    it("propagates a password hash failure as its original error and keeps sessions", async () => {
      const key = `forgot_otp:${mockUser.email}`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);
      const hashError = new Error("argon2 failure");
      vi.spyOn(authService, "hashPassword").mockRejectedValueOnce(hashError);

      await expect(
        authService.forgotPasswordReset({
          email: mockUser.email,
          otp: "654321",
          newPassword: "NewMatKhau#456",
        }),
      ).rejects.toBe(hashError);
      expect(mockUserRepo.updatePasswordHash).not.toHaveBeenCalled();
      expect(revokeAllMock).not.toHaveBeenCalled();
      expect(await cacheStore.getRaw(key)).not.toBeNull();
    });

    it("does not revoke sessions when the password update fails", async () => {
      const key = `forgot_otp:${mockUser.email}`;
      await cacheStore.setRaw(key, JSON.stringify({ code: "654321", attempts: 0 }), 120);
      mockUserRepo.findByEmail.mockResolvedValue(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      const dbError = new Error("database unavailable");
      mockUserRepo.updatePasswordHash.mockRejectedValueOnce(dbError);

      await expect(
        authService.forgotPasswordReset({
          email: mockUser.email,
          otp: "654321",
          newPassword: "NewMatKhau#456",
        }),
      ).rejects.toBe(dbError);
      expect(revokeAllMock).not.toHaveBeenCalled();
    });
  });

  describe("changePassword", () => {
    it("throws BusinessError USER_NOT_FOUND when user does not exist", async () => {
      mockUserRepo.findPasswordById.mockResolvedValueOnce(null);

      await expectBusinessError(
        authService.changePassword("non-existent", {
          oldPassword: "old",
          newPassword: "new_password",
        }),
        "USER_NOT_FOUND",
      );
    });

    it("throws BusinessError INVALID_OLD_PASSWORD when old password does not match", async () => {
      mockUserRepo.findPasswordById.mockResolvedValueOnce(mockUser);

      await expectBusinessError(
        authService.changePassword(mockUser.id, {
          oldPassword: "WrongOldPassword",
          newPassword: "new_password",
        }),
        "INVALID_OLD_PASSWORD",
      );
    });

    it("updates password, revokes the old session family, and keeps a concurrent login", async () => {
      mockUserRepo.findPasswordById.mockResolvedValueOnce(mockUser);
      const cleanup = vi.spyOn(cacheStore, "revokeRefreshFamily");
      mockUserRepo.updatePasswordHash.mockImplementationOnce(async () => {
        await sessions.create(mockUser.id, "new-session", new Date(), 0);
        return 0;
      });

      await authService.changePassword(mockUser.id, {
        oldPassword: "MatKhau#123",
        newPassword: "BrandNewPassword#456",
      });

      expect(mockUserRepo.updatePasswordHash).toHaveBeenCalledWith(
        mockUser.id,
        expect.any(String),
        mockUser.passwordHash,
      );
      expect(revokeAllMock).not.toHaveBeenCalled();
      expect(await sessions.isActive(mockUser.id, "new-session")).toBe(true);
      expect(cleanup).toHaveBeenCalledOnce();
    });

    it("rejects a concurrent password change using an obsolete password", async () => {
      mockUserRepo.findPasswordById.mockResolvedValueOnce(mockUser);
      mockUserRepo.updatePasswordHash.mockResolvedValueOnce(null);
      await expectBusinessError(
        authService.changePassword(mockUser.id, {
          oldPassword: "MatKhau#123",
          newPassword: "NewPassword#456",
        }),
        "INVALID_OLD_PASSWORD",
      );
    });

    it("does not revoke sessions when the password update fails", async () => {
      mockUserRepo.findPasswordById.mockResolvedValueOnce(mockUser);
      vi.spyOn(authService, "hashPassword").mockResolvedValue("hash");
      const dbError = new Error("database unavailable");
      mockUserRepo.updatePasswordHash.mockRejectedValueOnce(dbError);

      await expect(
        authService.changePassword(mockUser.id, {
          oldPassword: "MatKhau#123",
          newPassword: "BrandNewPassword#456",
        }),
      ).rejects.toBe(dbError);
      expect(revokeAllMock).not.toHaveBeenCalled();
    });
  });
});
