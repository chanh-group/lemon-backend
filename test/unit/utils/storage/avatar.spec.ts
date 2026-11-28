import { afterEach, describe, expect, it, vi } from "vitest";
import {
  avatarObjectKeyFromUrl,
  avatarUrlForObjectKey,
  groupAvatarObjectKeyFromUrl,
  groupAvatarUrlForObjectKey,
  isAvatarFileName,
  publicAvatarUrl,
  storedAvatarRef,
} from "../../../../src/utils/storage/avatar.js";

const userId = "0193a2b1-0000-7000-8000-000000000001";
const groupId = "0193a2b1-0000-7000-8000-000000000002";
const fileName = "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b.png";

describe("avatar URL helpers", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips a stable API URL to its user-scoped object key", () => {
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.com");
    const url = avatarUrlForObjectKey(userId, `avatars/${userId}/${fileName}`);

    expect(url).toBe(`https://api.example.com/api/files/avatars/${userId}/${fileName}`);
    expect(avatarObjectKeyFromUrl(url, userId)).toBe(`avatars/${userId}/${fileName}`);
  });

  it("resolves legacy URLs from another origin by path", () => {
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.com");
    expect(
      avatarObjectKeyFromUrl(
        `http://localhost:3000/api/files/avatars/${userId}/${fileName}`,
        userId,
      ),
    ).toBe(`avatars/${userId}/${fileName}`);
    expect(
      groupAvatarObjectKeyFromUrl(
        `http://localhost:3000/api/files/group-avatars/${groupId}/${fileName}`,
        groupId,
      ),
    ).toBe(`group-avatars/${groupId}/${fileName}`);
  });

  it("rejects non-avatar filenames and URLs outside the configured user path", () => {
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.com");

    expect(isAvatarFileName("../../secret.png")).toBe(false);
    expect(
      avatarObjectKeyFromUrl(
        `https://api.example.com/api/files/avatars/${userId}/${fileName}?x=1`,
        userId,
      ),
    ).toBeNull();
    expect(
      avatarObjectKeyFromUrl(`https://api.example.com/api/files/avatars/other/${fileName}`, userId),
    ).toBeNull();
  });

  it("stores avatars origin-free and rebuilds them from the current API origin", () => {
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.com");
    const path = `/api/files/avatars/${userId}/${fileName}`;

    expect(storedAvatarRef(`http://localhost:3000${path}`)).toBe(path);
    expect(storedAvatarRef(`https://old.example.com${path}`)).toBe(path);
    expect(publicAvatarUrl(path)).toBe(`https://api.example.com${path}`);
    expect(publicAvatarUrl(`http://localhost:3000${path}`)).toBe(`https://api.example.com${path}`);

    vi.stubEnv("API_PUBLIC_URL", "https://api.new-domain.com");
    expect(publicAvatarUrl(path)).toBe(`https://api.new-domain.com${path}`);
  });

  it("passes inline data avatars through untouched", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    expect(storedAvatarRef(dataUrl)).toBe(dataUrl);
    expect(publicAvatarUrl(dataUrl)).toBe(dataUrl);
  });

  it("builds group avatar URLs from the current API origin", () => {
    vi.stubEnv("API_PUBLIC_URL", "https://api.example.com");
    expect(groupAvatarUrlForObjectKey(groupId, `group-avatars/${groupId}/${fileName}`)).toBe(
      `https://api.example.com/api/files/group-avatars/${groupId}/${fileName}`,
    );
  });
});
