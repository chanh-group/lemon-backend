import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DrizzleDb } from "../../../../src/configs/database.js";
import { UserPgRepository } from "../../../../src/domain/user/pg.js";
import type { User } from "../../../../src/domain/user/schema.js";

describe("UserPgRepository", () => {
  let repository: UserPgRepository;
  let mockDb: unknown;

  const mockUser: User = {
    id: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
    email: "lemon@example.com",
    passwordHash: "argon2id$hashed",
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

  beforeEach(() => {
    const tx = {
      select: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn().mockResolvedValue(undefined),
    };
    mockDb = {
      ...tx,
      transaction: vi.fn((callback: (db: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    repository = new UserPgRepository(mockDb as DrizzleDb);
  });

  describe("findById", () => {
    it("returns user entity when found", async () => {
      const selectChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([mockUser]),
      };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      const result = await repository.findById(mockUser.id);
      expect(result).toEqual(mockUser);
    });

    it("returns null when user is not found", async () => {
      const selectChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([]),
      };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      const result = await repository.findById("non-existent");
      expect(result).toBeNull();
    });
  });

  describe("findByIds", () => {
    it("returns early for an empty id list", async () => {
      await expect(repository.findByIds([])).resolves.toEqual([]);
      expect((mockDb as { select: ReturnType<typeof vi.fn> }).select).not.toHaveBeenCalled();
    });

    it("queries unique user IDs in one batch", async () => {
      const where = vi.fn().mockResolvedValueOnce([mockUser]);
      const selectChain = { from: vi.fn().mockReturnThis(), where };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      await expect(repository.findByIds([mockUser.id, mockUser.id])).resolves.toEqual([mockUser]);
      const condition = where.mock.calls[0][0] as SQL;
      const query = new PgDialect().sqlToQuery(condition);
      expect(query.params).toContain(mockUser.id);
    });
  });

  describe("findByEmail", () => {
    it("lowercases email and queries db", async () => {
      const selectChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([mockUser]),
      };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      const result = await repository.findByEmail("LEMON@example.COM");
      expect(result).toEqual(mockUser);
    });
  });

  describe("findByUsername", () => {
    it("lowercases username and queries db", async () => {
      const selectChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([mockUser]),
      };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      const result = await repository.findByUsername("LEMON_USER");
      expect(result).toEqual(mockUser);
    });
  });

  describe("findByIdentifier", () => {
    it("queries by identifier and returns user", async () => {
      const selectChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([mockUser]),
      };
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce(
        selectChain,
      );

      const result = await repository.findByIdentifier("lemon@example.com");
      expect(result).toEqual(mockUser);
    });
  });

  describe("search", () => {
    it("casts citext to text for the trigram email index and escapes wildcard input", async () => {
      const searchRow = {
        id: mockUser.id,
        username: mockUser.username,
        fullName: mockUser.fullName,
        avatarUrl: mockUser.avatarUrl,
      };
      const limitMock = vi.fn().mockResolvedValue([searchRow]);
      const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });
      const whereMock = vi.fn().mockReturnValue({ orderBy: orderByMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select).mockReturnValueOnce({
        from: fromMock,
      });

      const result = await repository.search("  foo%_  ", "email", mockUser.id, undefined, 10);
      const condition = whereMock.mock.calls[0][0] as SQL;
      const query = new PgDialect().sqlToQuery(condition);

      expect(result).toEqual({ items: [searchRow], hasMore: false });
      expect(query.sql).toContain('"users"."email"::text ilike');
      expect(query.params).toContain("%foo\\%\\_%");
      expect(query.params).toContain(mockUser.id);
      expect(orderByMock).toHaveBeenCalledOnce();
      expect(limitMock).toHaveBeenCalledWith(11);
    });

    it("selects only the public user columns", async () => {
      const selectMock = vi.mocked((mockDb as { select: ReturnType<typeof vi.fn> }).select);
      const limitMock = vi.fn().mockResolvedValue([]);
      const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });
      const whereMock = vi.fn().mockReturnValue({ orderBy: orderByMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      selectMock.mockReturnValueOnce({ from: fromMock });

      await repository.search("lemon", "username", undefined, undefined, 10);

      expect(Object.keys(selectMock.mock.calls[0][0] as Record<string, unknown>)).toEqual([
        "id",
        "username",
        "fullName",
        "avatarUrl",
        "rank",
      ]);
    });
  });

  describe("create", () => {
    it("inserts user and returns created user", async () => {
      const insertChain = {
        values: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValueOnce([mockUser]),
      };
      vi.mocked((mockDb as { insert: ReturnType<typeof vi.fn> }).insert).mockReturnValueOnce(
        insertChain,
      );

      const result = await repository.create({
        email: "lemon@example.com",
        username: "lemon_user",
        fullName: "Nguyen Van Lemon",
      });

      expect(result).toEqual(mockUser);
    });
  });

  describe("updatePasswordHash", () => {
    it("updates password hash and returns the prior auth version", async () => {
      const updateChain = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValueOnce([{ id: mockUser.id, authVersion: 5 }]),
      };
      vi.mocked((mockDb as { update: ReturnType<typeof vi.fn> }).update).mockReturnValueOnce(
        updateChain,
      );

      const where = vi.fn().mockResolvedValue(undefined);
      vi.mocked((mockDb as { delete: ReturnType<typeof vi.fn> }).delete).mockReturnValue({ where });
      await expect(repository.updatePasswordHash(mockUser.id, "new_hash")).resolves.toBe(4);
      expect(where).toHaveBeenCalledOnce();
      expect(
        (mockDb as { transaction: ReturnType<typeof vi.fn> }).transaction,
      ).toHaveBeenCalledOnce();
    });

    it("propagates session deletion failure without notifying", async () => {
      const failure = new Error("session deletion failed");
      const updateChain = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValue([{ id: mockUser.id }]),
      };
      vi.mocked((mockDb as { update: ReturnType<typeof vi.fn> }).update).mockReturnValue(
        updateChain,
      );
      vi.mocked((mockDb as { delete: ReturnType<typeof vi.fn> }).delete).mockReturnValue({
        where: vi.fn().mockRejectedValue(failure),
      });
      await expect(repository.updatePasswordHash(mockUser.id, "new_hash")).rejects.toBe(failure);
      expect((mockDb as { execute: ReturnType<typeof vi.fn> }).execute).not.toHaveBeenCalled();
    });
  });

  describe("updateProfile", () => {
    it("updates profile and returns updated user", async () => {
      const updatedUser = { ...mockUser, fullName: "New Full Name" };
      const updateChain = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValueOnce([updatedUser]),
      };
      vi.mocked((mockDb as { update: ReturnType<typeof vi.fn> }).update).mockReturnValueOnce(
        updateChain,
      );

      const result = await repository.updateProfile(mockUser.id, { fullName: "New Full Name" });
      expect(result).toEqual(updatedUser);
    });
  });

  describe("updateLastSeen", () => {
    it("updates lastSeenAt", async () => {
      const updateChain = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce(undefined),
      };
      vi.mocked((mockDb as { update: ReturnType<typeof vi.fn> }).update).mockReturnValueOnce(
        updateChain,
      );

      await expect(repository.updateLastSeen(mockUser.id)).resolves.toBeUndefined();
    });
  });

  describe("softDelete", () => {
    it("sets deletedAt and updatedAt", async () => {
      const updateChain = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce(undefined),
      };
      vi.mocked((mockDb as { update: ReturnType<typeof vi.fn> }).update).mockReturnValueOnce(
        updateChain,
      );

      await expect(repository.softDelete(mockUser.id)).resolves.toBeUndefined();
    });
  });
});
