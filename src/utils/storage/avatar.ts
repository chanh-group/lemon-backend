import { get_env } from "../../helpers/index.js";
import { DEFAULT_API_PUBLIC_URL } from "./constants.js";
import { StorageError } from "./error.js";

const AVATAR_FILE_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$/i;

export function isAvatarFileName(value: string): boolean {
  return AVATAR_FILE_NAME.test(value);
}

function publicApiOrigin(): string | null {
  const isProduction =
    get_env("APP_ENV", "") === "production" || get_env("NODE_ENV", "") === "production";
  const value = get_env("API_PUBLIC_URL", isProduction ? "" : DEFAULT_API_PUBLIC_URL);
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error("API_PUBLIC_URL must be an HTTPS origin");
    }
    return url.origin;
  } catch (err) {
    throw new StorageError("API_PUBLIC_URL must be a valid HTTPS origin", err);
  }
}

/** Path part of a stored avatar reference. `data:` URLs are returned untouched. */
function avatarPath(value: string): string | null {
  if (value.startsWith("/")) return value;
  try {
    return new URL(value).pathname;
  } catch {
    return null;
  }
}

/**
 * Value persisted in the DB: origin-free, so changing the API domain never invalidates stored rows.
 */
export function storedAvatarRef(value: string): string {
  return value.startsWith("data:") ? value : (avatarPath(value) ?? value);
}

/**
 * Absolute URL for API responses, rebuilt from the current API origin on every read.
 */
export function publicAvatarUrl(value: string): string {
  if (value.startsWith("data:")) return value;
  const origin = publicApiOrigin();
  const path = avatarPath(value);
  if (!origin || !path) return value;
  return `${origin}${path}`;
}

export function avatarUrlForObjectKey(userId: string, objectKey: string): string {
  const prefix = `avatars/${userId}/`;
  const fileName = objectKey.startsWith(prefix) ? objectKey.slice(prefix.length) : "";
  const origin = publicApiOrigin();
  if (!origin || !isAvatarFileName(fileName)) {
    throw new StorageError("Avatar URL configuration or object key is invalid");
  }
  return `${origin}/api/files/avatars/${encodeURIComponent(userId)}/${encodeURIComponent(fileName)}`;
}

export function avatarObjectKeyFromUrl(url: string, userId: string): string | null {
  try {
    // Relative paths and legacy absolute URLs (any origin) both resolve by path.
    const parsed = new URL(url, "http://avatar.invalid");
    const prefix = `/api/files/avatars/${encodeURIComponent(userId)}/`;
    if (!parsed.pathname.startsWith(prefix) || parsed.search || parsed.hash) {
      return null;
    }
    const fileName = decodeURIComponent(parsed.pathname.slice(prefix.length));
    if (!isAvatarFileName(fileName)) return null;
    return `avatars/${userId}/${fileName}`;
  } catch {
    return null;
  }
}

export function groupAvatarUrlForObjectKey(groupId: string, objectKey: string): string {
  const prefix = `group-avatars/${groupId}/`;
  const fileName = objectKey.startsWith(prefix) ? objectKey.slice(prefix.length) : "";
  const origin = publicApiOrigin();
  if (!origin || !isAvatarFileName(fileName)) {
    throw new StorageError("Group avatar URL configuration or object key is invalid");
  }
  return `${origin}/api/files/group-avatars/${encodeURIComponent(groupId)}/${encodeURIComponent(fileName)}`;
}

export function groupAvatarObjectKeyFromUrl(url: string, groupId: string): string | null {
  try {
    // Relative paths and legacy absolute URLs (any origin) both resolve by path.
    const parsed = new URL(url, "http://avatar.invalid");
    const prefix = `/api/files/group-avatars/${encodeURIComponent(groupId)}/`;
    if (!parsed.pathname.startsWith(prefix) || parsed.search || parsed.hash) {
      return null;
    }
    const fileName = decodeURIComponent(parsed.pathname.slice(prefix.length));
    if (!isAvatarFileName(fileName)) return null;
    return `group-avatars/${groupId}/${fileName}`;
  } catch {
    return null;
  }
}
