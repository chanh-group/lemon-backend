import type { NewUser, User } from "./schema.js";
import type { UserSummary, PublicUserResponse, UserResponseDto } from "./dto/response.js";
import type { CursorPage } from "../shared.js";

export type UserProfile = Pick<User, keyof UserResponseDto>;
export type PublicUserProfile = Pick<User, keyof PublicUserResponse>;
export type UserLoginRecord = UserProfile & Pick<User, "passwordHash" | "isActive" | "authVersion">;

export interface UserRepository {
  findById(id: string): Promise<UserProfile | null>;
  findIdentityById(id: string): Promise<Pick<User, "id"> | null>;
  findSummaryById(id: string): Promise<UserSummary | null>;
  findPasswordById(id: string): Promise<Pick<User, "id" | "passwordHash"> | null>;
  findByIds(ids: string[]): Promise<Pick<User, "id" | "isActive">[]>;
  findByEmail(email: string): Promise<Pick<User, "id"> | null>;
  findByUsername(username: string): Promise<Pick<User, "id"> | null>;
  findPublicByEmail(email: string): Promise<PublicUserProfile | null>;
  findPublicByUsername(username: string): Promise<PublicUserProfile | null>;
  findByIdentifier(identifier: string): Promise<UserLoginRecord | null>;
  search(
    query: string,
    field: "email" | "username",
    excludeId: string | undefined,
    cursor: string | undefined,
    limit: number,
  ): Promise<CursorPage<UserSummary>>;
  create(data: NewUser): Promise<UserProfile>;
  updatePasswordHash(id: string, hash: string, expectedHash?: string): Promise<number | null>;
  updateProfile(
    id: string,
    data: Partial<Pick<User, "fullName" | "avatarUrl" | "bio" | "phone">>,
  ): Promise<UserProfile | null>;
  updateLastSeen(id: string, lastSeenAt?: Date): Promise<void>;
  softDelete(id: string): Promise<void>;
}

export const USER_REPOSITORY = Symbol("USER_REPOSITORY");

export interface UserProfileCacheInvalidator {
  invalidateProfileFeeds(userId: string): Promise<void>;
}

export const USER_PROFILE_CACHE_INVALIDATOR = Symbol("USER_PROFILE_CACHE_INVALIDATOR");
