import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { CacheError } from "../../../../src/utils/cache/error.js";
import { OtpCheckOutcome, RotationOutcome } from "../../../../src/utils/cache/types.js";
import {
  EXTEND_LOCK_COMMAND,
  EXTEND_LOCK_LUA,
  CHECK_OTP_COMMAND,
  CHECK_OTP_LUA,
  CREATE_SESSION_COMMAND,
  CREATE_SESSION_LUA,
  RedisCacheService,
  REVOKE_SESSION_COMMAND,
  REVOKE_SESSION_LUA,
  REVOKE_FAMILY_COMMAND,
  REVOKE_FAMILY_LUA,
  RELEASE_LOCK_COMMAND,
  RELEASE_LOCK_LUA,
  ROTATE_REFRESH_COMMAND,
  ROTATE_REFRESH_LUA,
  registerCacheCommands,
  type RedisWithCacheCommands,
} from "../../../../src/utils/cache/redis.js";

function serviceWith(commands: Record<string, unknown>): {
  service: RedisCacheService;
  redis: Record<string, ReturnType<typeof vi.fn>>;
} {
  const redis = {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    pipeline: vi.fn(),
    ...commands,
  };
  return {
    service: new RedisCacheService(redis as unknown as RedisWithCacheCommands),
    redis: redis as Record<string, ReturnType<typeof vi.fn>>,
  };
}

const ROTATION = {
  oldKey: "a",
  newKey: "b",
  sessionKey: "s",
  subject: "u",
  oldJti: "o",
  newJti: "n",
  ttlSecs: 60,
};

describe.skipIf(!process.env.TEST_REDIS_URL)("RedisCacheService with Redis", () => {
  it("extends only the current lock owner without restoring a missing lock", async () => {
    const redis = new Redis(process.env.TEST_REDIS_URL!);
    const key = `test:extend-lock:${randomUUID()}`;
    registerCacheCommands(redis);
    const service = new RedisCacheService(redis as RedisWithCacheCommands);

    try {
      expect(await service.extendLock(key, "first", 120)).toBe(false);
      expect(await redis.exists(key)).toBe(0);

      expect(await service.tryAcquireLock(key, "first", 30)).toBe(true);
      expect(await service.extendLock(key, "stale", 120)).toBe(false);
      expect(await redis.get(key)).toBe("first");
      expect(await redis.ttl(key)).toBeLessThanOrEqual(30);
      expect(await redis.ttl(key)).toBeGreaterThan(0);

      expect(await service.extendLock(key, "first", 120)).toBe(true);
      expect(await redis.get(key)).toBe("first");
      expect(await redis.ttl(key)).toBeGreaterThan(110);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(120);

      await service.releaseLock(key, "first");
      expect(await service.tryAcquireLock(key, "second", 30)).toBe(true);
      expect(await service.extendLock(key, "first", 120)).toBe(false);
      expect(await redis.get(key)).toBe("second");
      expect(await redis.ttl(key)).toBeGreaterThan(0);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(30);
      expect(await service.extendLock(key, "second", 120)).toBe(true);
      expect(await redis.ttl(key)).toBeGreaterThan(110);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(120);
    } finally {
      await redis.del(key);
      await redis.quit();
    }
  });
});

describe("RedisCacheService", () => {
  it("maps rotate 1/0 to Rotated/Stale with KEYS/ARGV in order", async () => {
    const { service, redis } = serviceWith({ rotateRefresh: vi.fn().mockResolvedValue(1) });
    expect(await service.rotateRefreshToken(ROTATION)).toBe(RotationOutcome.Rotated);
    expect(redis["rotateRefresh"]).toHaveBeenCalledWith(3, "a", "b", "s", "u", "o", "n", 60);
    redis["rotateRefresh"].mockResolvedValue(0);
    expect(await service.rotateRefreshToken(ROTATION)).toBe(RotationOutcome.Stale);
  });

  it("wraps transport errors as CacheError, never as Stale", async () => {
    const { service } = serviceWith({ get: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(service.getRaw("k")).rejects.toBeInstanceOf(CacheError);
    const failed = serviceWith({ rotateRefresh: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(failed.service.rotateRefreshToken(ROTATION)).rejects.toBeInstanceOf(CacheError);
  });

  it("deleteMany pipelines DEL and skips empty", async () => {
    const exec = vi.fn().mockResolvedValue([
      [null, 1],
      [null, 1],
    ]);
    const { service, redis } = serviceWith({
      pipeline: vi.fn().mockReturnValue({ exec }),
    });
    await service.deleteMany(["a", "b"]);
    expect(redis["pipeline"]).toHaveBeenCalledWith([
      ["del", "a"],
      ["del", "b"],
    ]);
    await service.deleteMany([]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("registers all Lua commands", () => {
    const defineCommand = vi.fn();
    registerCacheCommands({ defineCommand });
    expect(defineCommand).toHaveBeenCalledTimes(7);
    expect(defineCommand).toHaveBeenCalledWith(ROTATE_REFRESH_COMMAND, { lua: ROTATE_REFRESH_LUA });
    expect(defineCommand).toHaveBeenCalledWith(CREATE_SESSION_COMMAND, { lua: CREATE_SESSION_LUA });
    expect(defineCommand).toHaveBeenCalledWith(REVOKE_SESSION_COMMAND, { lua: REVOKE_SESSION_LUA });
    expect(defineCommand).toHaveBeenCalledWith(REVOKE_FAMILY_COMMAND, { lua: REVOKE_FAMILY_LUA });
    expect(defineCommand).toHaveBeenCalledWith(CHECK_OTP_COMMAND, { lua: CHECK_OTP_LUA });
    expect(defineCommand).toHaveBeenCalledWith(RELEASE_LOCK_COMMAND, { lua: RELEASE_LOCK_LUA });
    expect(defineCommand).toHaveBeenCalledWith(EXTEND_LOCK_COMMAND, { lua: EXTEND_LOCK_LUA });
  });

  it("revokes a family with one Redis command", async () => {
    const { service, redis } = serviceWith({ revokeFamily: vi.fn().mockResolvedValue(1) });
    await service.revokeRefreshFamily("sessions", ["user", "otp"]);
    expect(redis["revokeFamily"]).toHaveBeenCalledWith(
      3,
      "sessions",
      "user",
      "otp",
      "refreshToken:",
    );
  });

  it("maps otp codes", async () => {
    const { service } = serviceWith({
      checkOtp: vi
        .fn()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(-2)
        .mockResolvedValueOnce(-1),
    });
    expect(await service.checkOtpCode("k", "c", 5)).toBe(OtpCheckOutcome.Match);
    expect(await service.checkOtpCode("k", "c", 5)).toBe(OtpCheckOutcome.Mismatch);
    expect(await service.checkOtpCode("k", "c", 5)).toBe(OtpCheckOutcome.Locked);
    expect(await service.checkOtpCode("k", "c", 5)).toBe(OtpCheckOutcome.Missing);
  });

  it("requests atomic OTP consumption when asked", async () => {
    const { service, redis } = serviceWith({ checkOtp: vi.fn().mockResolvedValue(1) });
    await service.checkOtpCode("otp", "123456", 5, true);
    expect(redis["checkOtp"]).toHaveBeenCalledWith(1, "otp", "123456", 5, "1");
  });

  it("maps SET NX OK to true and null to false", async () => {
    const { service, redis } = serviceWith({ set: vi.fn().mockResolvedValue("OK") });
    expect(await service.tryAcquireLock("lock:k", "t", 60)).toBe(true);
    expect(redis["set"]).toHaveBeenCalledWith("lock:k", "t", "EX", 60, "NX");
    redis["set"].mockResolvedValue(null);
    expect(await service.tryAcquireLock("lock:k", "t", 60)).toBe(false);
  });

  it("extends only a matching lock and wraps failures", async () => {
    const { service, redis } = serviceWith({
      extendLock: vi
        .fn()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0)
        .mockRejectedValueOnce(new Error("down")),
    });
    expect(await service.extendLock("lock:k", "t", 60)).toBe(true);
    expect(redis["extendLock"]).toHaveBeenCalledWith(1, "lock:k", "t", 60);
    expect(await service.extendLock("lock:k", "old", 60)).toBe(false);
    await expect(service.extendLock("lock:k", "t", 60)).rejects.toBeInstanceOf(CacheError);
  });

  it("releaseLock calls the Lua command with the key and token", async () => {
    const { service, redis } = serviceWith({ releaseLock: vi.fn().mockResolvedValue(1) });
    await service.releaseLock("lock:k", "t");
    expect(redis["releaseLock"]).toHaveBeenCalledWith(1, "lock:k", "t");
  });

  it("wraps lock acquire/release transport errors in CacheError", async () => {
    const acquire = serviceWith({ set: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(acquire.service.tryAcquireLock("lock:k", "t", 60)).rejects.toBeInstanceOf(
      CacheError,
    );
    const release = serviceWith({ releaseLock: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(release.service.releaseLock("lock:k", "t")).rejects.toBeInstanceOf(CacheError);
  });
});
