import { relationshipRepositoryFixture } from "../friend/fixtures.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserController } from "../../../../src/domain/user/controller.js";
import type { UserService } from "../../../../src/domain/user/service.js";
import type { User } from "../../../../src/domain/user/schema.js";

describe("UserController", () => {
  const mockUser: User = {
    id: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
    email: "lemon@example.com",
    username: "lemon_user",
    fullName: "Lemon User",
    avatarUrl: "https://example.com/avatar.jpg",
    bio: "Test bio",
    phone: null,
    passwordHash: "hash",
    authVersion: 0,
    googleId: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    lastSeenAt: new Date("2026-01-01T12:00:00Z"),
    isActive: true,
    deletedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };

  const findByUsername = vi.fn();
  const findByEmail = vi.fn();
  const updateProfile = vi.fn();
  const search = vi.fn();

  const mockUserService = {
    findByUsername,
    findByEmail,
    updateProfile,
    search,
  } as unknown as UserService;

  const controller = new UserController(mockUserService, relationshipRepositoryFixture());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getByUsername", () => {
    it("returns mapped user when found", async () => {
      findByUsername.mockResolvedValueOnce(mockUser);

      const res = await controller.getByUsername("@lemon_user", { id: mockUser.id });
      expect(findByUsername).toHaveBeenCalledWith("lemon_user");
      expect(res).toEqual({
        success: true,
        message: "OK",
        data: expect.objectContaining({
          id: mockUser.id,
          username: "lemon_user",
        }),
      });
    });

    it("returns null when user not found", async () => {
      findByUsername.mockResolvedValueOnce(null);

      const res = await controller.getByUsername("unknown", { id: mockUser.id });
      expect(res).toEqual({
        success: true,
        message: "OK",
        data: null,
      });
    });
  });

  describe("getByEmail", () => {
    it("returns mapped user when found", async () => {
      findByEmail.mockResolvedValueOnce(mockUser);

      const res = await controller.getByEmail(" lemon@example.com ", { id: mockUser.id });
      expect(findByEmail).toHaveBeenCalledWith("lemon@example.com");
      expect(res).toEqual({
        success: true,
        message: "OK",
        data: expect.objectContaining({
          id: mockUser.id,
          username: "lemon_user",
        }),
      });
    });

    it("returns null when user not found", async () => {
      findByEmail.mockResolvedValueOnce(null);

      const res = await controller.getByEmail("unknown@example.com", { id: mockUser.id });
      expect(res).toEqual({
        success: true,
        message: "OK",
        data: null,
      });
    });
  });

  describe("updateProfile", () => {
    it("updates and returns user response", async () => {
      updateProfile.mockResolvedValueOnce({
        id: mockUser.id,
        email: mockUser.email,
        username: mockUser.username,
        fullName: "Updated Full Name",
        avatarUrl: "https://example.com/new-avatar.png",
        bio: "Updated Bio",
        phone: "0123456789",
        emailVerifiedAt: mockUser.emailVerifiedAt,
        lastSeenAt: mockUser.lastSeenAt,
        createdAt: mockUser.createdAt,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      const res = await controller.updateProfile(
        { id: mockUser.id },
        {
          fullName: "Updated Full Name",
          avatarUrl: "https://example.com/new-avatar.png",
          bio: "Updated Bio",
          phone: "0123456789",
        },
      );

      expect(updateProfile).toHaveBeenCalledWith(mockUser.id, {
        fullName: "Updated Full Name",
        avatarUrl: "https://example.com/new-avatar.png",
        bio: "Updated Bio",
        phone: "0123456789",
      });

      expect(res).toEqual({
        success: true,
        message: "OK",
        data: expect.objectContaining({
          fullName: "Updated Full Name",
          avatarUrl: "https://example.com/new-avatar.png",
          bio: "Updated Bio",
        }),
      });
    });

    it("supports setting avatarUrl to null to remove avatar", async () => {
      updateProfile.mockResolvedValueOnce({
        id: mockUser.id,
        email: mockUser.email,
        username: mockUser.username,
        fullName: mockUser.fullName,
        avatarUrl: null,
        bio: mockUser.bio,
        phone: mockUser.phone,
        emailVerifiedAt: mockUser.emailVerifiedAt,
        lastSeenAt: mockUser.lastSeenAt,
        createdAt: mockUser.createdAt,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      const res = await controller.updateProfile({ id: mockUser.id }, { avatarUrl: null });

      expect(updateProfile).toHaveBeenCalledWith(mockUser.id, { avatarUrl: null });
      expect(res.data?.avatarUrl).toBeNull();
    });

    it("supports partial update with bio only", async () => {
      updateProfile.mockResolvedValueOnce({
        id: mockUser.id,
        email: mockUser.email,
        username: mockUser.username,
        fullName: mockUser.fullName,
        avatarUrl: mockUser.avatarUrl,
        bio: "Only new bio",
        phone: mockUser.phone,
        emailVerifiedAt: mockUser.emailVerifiedAt,
        lastSeenAt: mockUser.lastSeenAt,
        createdAt: mockUser.createdAt,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      const res = await controller.updateProfile({ id: mockUser.id }, { bio: "Only new bio" });

      expect(updateProfile).toHaveBeenCalledWith(mockUser.id, { bio: "Only new bio" });
      expect(res.data?.bio).toBe("Only new bio");
    });
  });

  describe("search", () => {
    it("returns users including avatarUrl when found", async () => {
      search.mockResolvedValueOnce({
        items: [
          {
            id: mockUser.id,
            username: mockUser.username,
            fullName: mockUser.fullName,
            avatarUrl: mockUser.avatarUrl,
            bio: mockUser.bio,
          },
        ],
        hasMore: false,
      });

      const res = await controller.search("lemon", "username", { id: "caller-id" });
      expect(search).toHaveBeenCalledWith("lemon", "username", "caller-id", undefined, 20);
      expect(res).toEqual({
        hasMore: false,
        items: [
          {
            id: mockUser.id,
            name: mockUser.fullName,
            username: mockUser.username,
            avatarUrl: mockUser.avatarUrl,
          },
        ],
      });
    });

    it("returns empty items when query is too short", async () => {
      const res = await controller.search("a", "username", { id: "caller-id" });
      expect(search).not.toHaveBeenCalled();
      expect(res).toEqual({ items: [], hasMore: false });
    });
  });
});
