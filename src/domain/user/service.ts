import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import {
  CreateUserInput,
  createUserSchema,
  UpdateUserInput,
  updateUserSchema,
} from "./dto/request.js";
import { toUserResponse } from "./dto/mapper.js";
import type { UserResponseDto, UserSummary } from "./dto/response.js";
import type { CursorPage } from "../shared.js";
import { USER_PROFILE_CACHE_INVALIDATOR, USER_REPOSITORY } from "./repository.js";
import type {
  UserProfileCacheInvalidator,
  UserRepository,
  UserProfile,
  PublicUserProfile,
  UserLoginRecord,
} from "./repository.js";
import { BusinessError } from "../../utils/errors/business.js";
import { mapUniqueViolation } from "../../utils/errors/pg.js";
import { parseSchemaIssues } from "../../utils/validation.js";
import {
  USER_AVATAR_ALLOWED_MIME,
  USER_AVATAR_MAX_BYTES,
  USER_AVATAR_MAX_MB,
} from "../../utils/cache/constants.js";
import { STORAGE_SERVICE, type StorageService } from "../../utils/storage/store.js";
import { avatarObjectKeyFromUrl } from "../../utils/storage/avatar.js";

// MIME alternation is built from USER_AVATAR_ALLOWED_MIME — single source of truth.
const AVATAR_DATA_URL_REGEX = new RegExp(
  `^data:(${USER_AVATAR_ALLOWED_MIME.map((m) => m.replace(/[^\w/]/g, "\\$&")).join("|")});base64,([A-Za-z0-9+/]+={0,2})$`,
);

function validateDataAvatar(dataUrl: string): void {
  const match = AVATAR_DATA_URL_REGEX.exec(dataUrl);
  const payload = match?.[2];
  if (!match || !payload || Buffer.from(payload, "base64").toString("base64") !== payload) {
    throw new BusinessError("FILE_TYPE_NOT_ALLOWED");
  }
  const sizeBytes = Buffer.byteLength(payload, "base64");
  if (sizeBytes === 0) throw new BusinessError("BAD_REQUEST");
  if (sizeBytes > USER_AVATAR_MAX_BYTES) {
    throw new BusinessError("FILE_TOO_LARGE", { maxMb: String(USER_AVATAR_MAX_MB) });
  }
}

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    @Inject(USER_REPOSITORY)
    private readonly userRepo: UserRepository,
    @Optional()
    @Inject(USER_PROFILE_CACHE_INVALIDATOR)
    private readonly profileCacheInvalidator?: UserProfileCacheInvalidator,
    @Optional() @Inject(STORAGE_SERVICE) private readonly storage?: StorageService,
  ) {}

  async findById(id: string): Promise<UserProfile | null> {
    return this.userRepo.findById(id);
  }

  findSummaryById(id: string): Promise<UserSummary | null> {
    return this.userRepo.findSummaryById(id);
  }

  async findByEmail(email: string): Promise<PublicUserProfile | null> {
    return this.userRepo.findPublicByEmail(email);
  }

  async findByUsername(username: string): Promise<PublicUserProfile | null> {
    return this.userRepo.findPublicByUsername(username);
  }

  async findByIdentifier(identifier: string): Promise<UserLoginRecord | null> {
    return this.userRepo.findByIdentifier(identifier);
  }

  async search(
    query: string,
    field: "email" | "username",
    excludeId: string | undefined,
    cursor: string | undefined,
    limit: number,
  ): Promise<CursorPage<UserSummary>> {
    return this.userRepo.search(query, field, excludeId, cursor, limit);
  }

  async create(input: CreateUserInput): Promise<UserProfile> {
    const parsed = createUserSchema.safeParse(input);
    if (!parsed.success) {
      throw BusinessError.validation(parseSchemaIssues(parsed.error.issues));
    }
    const data = parsed.data;

    const [existingEmail, existingUsername] = await Promise.all([
      this.userRepo.findByEmail(data.email),
      this.userRepo.findByUsername(data.username),
    ]);
    if (existingEmail) {
      throw new BusinessError("USER_ALREADY_EXISTS");
    }
    if (existingUsername) {
      throw new BusinessError("USERNAME_TAKEN");
    }

    try {
      const created = await this.userRepo.create(data);
      this.logger.log("User created successfully", { userId: created.id });
      return created;
    } catch (err: unknown) {
      const mapped = mapUniqueViolation(err, [
        ["email", data.email],
        ["username", data.username],
      ]);
      if (mapped !== err) {
        throw mapped;
      }
      throw err;
    }
  }

  async getProfile(id: string): Promise<UserResponseDto> {
    const user = await this.userRepo.findById(id);
    if (!user) {
      throw new BusinessError("USER_NOT_FOUND");
    }
    return toUserResponse(user);
  }

  async updateProfile(id: string, input: UpdateUserInput): Promise<UserResponseDto> {
    const parsed = updateUserSchema.safeParse(input);
    if (!parsed.success) {
      throw BusinessError.validation(parseSchemaIssues(parsed.error.issues));
    }

    const avatarUrl = parsed.data.avatarUrl;
    if (typeof avatarUrl === "string") {
      if (avatarUrl.startsWith("data:")) {
        validateDataAvatar(avatarUrl);
      } else {
        const objectKey = avatarObjectKeyFromUrl(avatarUrl, id);
        if (!objectKey) throw new BusinessError("INVALID_OBJECT_KEY");
        if (!this.storage) throw new BusinessError("OBJECT_NOT_UPLOADED");
        const object = await this.storage.headObject(objectKey);
        if (!object) throw new BusinessError("OBJECT_NOT_UPLOADED");
        if (object.contentLength > USER_AVATAR_MAX_BYTES) {
          throw new BusinessError("FILE_TOO_LARGE", { maxMb: String(USER_AVATAR_MAX_MB) });
        }
        if (
          object.contentLength < 1 ||
          !(USER_AVATAR_ALLOWED_MIME as readonly string[]).includes(object.contentType)
        ) {
          throw new BusinessError("FILE_TYPE_NOT_ALLOWED");
        }
      }
    }

    const updated = await this.userRepo.updateProfile(id, parsed.data);
    if (!updated) {
      throw new BusinessError("USER_NOT_FOUND");
    }

    if (parsed.data.fullName !== undefined || parsed.data.avatarUrl !== undefined) {
      await this.profileCacheInvalidator?.invalidateProfileFeeds(id);
    }

    // shortcut: replaced avatar objects stay in storage; add a DB-backed cleanup queue before deleting to avoid races with concurrent profile updates.
    this.logger.log("User profile updated", { userId: id });
    return toUserResponse(updated);
  }

  async updatePasswordHash(id: string, hash: string): Promise<void> {
    if ((await this.userRepo.updatePasswordHash(id, hash)) === null) {
      throw new BusinessError("USER_NOT_FOUND");
    }
    this.logger.log("User password hash updated", { userId: id });
  }

  async updateLastSeen(id: string, lastSeenAt?: Date): Promise<void> {
    await this.userRepo.updateLastSeen(id, lastSeenAt);
  }

  async softDelete(id: string): Promise<void> {
    await this.userRepo.softDelete(id);
    this.logger.log("User soft deleted", { userId: id });
  }
}
