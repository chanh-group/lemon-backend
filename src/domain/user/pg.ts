import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, asc, eq, gt, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import type {
  UserRepository,
  UserProfile,
  UserLoginRecord,
  PublicUserProfile,
} from "./repository.js";
import type { NewUser, User } from "./schema.js";
import type { UserSummary } from "./dto/response.js";
import { users } from "./schema.js";
import { toCursorPage, isUuid } from "../shared.js";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../pagination.constants.js";
import { BusinessError } from "../../utils/errors/business.js";
import { AUTH_REVOCATION_CHANNEL } from "../auth/constants.js";
import { authSessions } from "../auth/schema.js";
import {
  USER_SEARCH_RANK_FALLBACK,
  USER_SEARCH_RANK_FULL_NAME_PREFIX,
  USER_SEARCH_RANK_MAX,
} from "./constants.js";

function encodeSearchCursor(rank: number, id: string): string {
  return Buffer.from(`${rank}:${id}`).toString("base64url");
}

function decodeSearchCursor(cursor: string): { rank: number; id: string } {
  const parts = Buffer.from(cursor, "base64url").toString("utf8").split(":");
  const [rank, id] = parts;
  const value = Number(rank);
  if (
    parts.length !== 2 ||
    !/^[0-9]+$/.test(rank ?? "") ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > USER_SEARCH_RANK_MAX ||
    !id ||
    !isUuid(id)
  ) {
    throw new BusinessError("BAD_REQUEST");
  }
  return { rank: value, id };
}

const summaryColumns = {
  id: users.id,
  username: users.username,
  fullName: users.fullName,
  avatarUrl: users.avatarUrl,
};
const publicColumns = { ...summaryColumns, bio: users.bio };
const profileColumns = {
  ...publicColumns,
  email: users.email,
  phone: users.phone,
  emailVerifiedAt: users.emailVerifiedAt,
  lastSeenAt: users.lastSeenAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

@Injectable()
export class UserPgRepository implements UserRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(id: string): Promise<UserProfile | null> {
    const [result] = await this.db
      .select(profileColumns)
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findIdentityById(id: string): Promise<Pick<User, "id"> | null> {
    const [result] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findSummaryById(id: string): Promise<UserSummary | null> {
    const [result] = await this.db
      .select(summaryColumns)
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findPasswordById(id: string): Promise<Pick<User, "id" | "passwordHash"> | null> {
    const [result] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findByIds(ids: string[]): Promise<Pick<User, "id" | "isActive">[]> {
    if (ids.length === 0) return [];
    return this.db
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(and(inArray(users.id, [...new Set(ids)]), isNull(users.deletedAt)));
  }

  async findByEmail(email: string): Promise<Pick<User, "id"> | null> {
    const [result] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, email.toLowerCase().trim()), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findByUsername(username: string): Promise<Pick<User, "id"> | null> {
    const [result] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.username, username.toLowerCase().trim()), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findPublicByEmail(email: string): Promise<PublicUserProfile | null> {
    const [result] = await this.db
      .select(publicColumns)
      .from(users)
      .where(and(eq(users.email, email.toLowerCase().trim()), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findPublicByUsername(username: string): Promise<PublicUserProfile | null> {
    const [result] = await this.db
      .select(publicColumns)
      .from(users)
      .where(and(eq(users.username, username.toLowerCase().trim()), isNull(users.deletedAt)));
    return result ?? null;
  }

  async findByIdentifier(identifier: string): Promise<UserLoginRecord | null> {
    const clean = identifier.toLowerCase().trim();
    const [result] = await this.db
      .select({
        ...profileColumns,
        passwordHash: users.passwordHash,
        isActive: users.isActive,
        authVersion: users.authVersion,
      })
      .from(users)
      .where(and(or(eq(users.email, clean), eq(users.username, clean)), isNull(users.deletedAt)));
    return result ?? null;
  }

  async search(
    query: string,
    field: "email" | "username",
    excludeId?: string,
    cursor?: string,
    limit = DEFAULT_PAGE_SIZE,
  ) {
    const clean = query.trim().toLowerCase();
    const escaped = clean.replace(/[\\%_]/g, "\\$&");
    const pattern = `%${escaped}%`;
    const prefix = `${escaped}%`;
    const usernameRank = sql<number>`CASE
      WHEN ${users.username} = ${clean} THEN 0
      WHEN ${users.username} ILIKE ${prefix} THEN 1
      WHEN ${users.fullName} ILIKE ${prefix} THEN ${USER_SEARCH_RANK_FULL_NAME_PREFIX}
      ELSE ${USER_SEARCH_RANK_FALLBACK}
    END`;
    const searchFilter =
      field === "email"
        ? ilike(sql<string>`${users.email}::text`, pattern)
        : or(ilike(users.username, pattern), ilike(users.fullName, pattern));
    const filters = [searchFilter, isNull(users.deletedAt)];
    if (excludeId) {
      filters.push(ne(users.id, excludeId));
    }
    if (cursor) {
      if (field === "email") {
        if (!isUuid(cursor)) throw new BusinessError("BAD_REQUEST");
        filters.push(gt(users.id, cursor));
      } else {
        const decoded = decodeSearchCursor(cursor);
        filters.push(
          or(
            gt(usernameRank, decoded.rank),
            and(eq(usernameRank, decoded.rank), gt(users.id, decoded.id)),
          )!,
        );
      }
    }
    const pageSize = Math.min(Math.max(limit, 1), MAX_PAGE_SIZE);
    const rows = await this.db
      .select({
        ...summaryColumns,
        rank: field === "username" ? usernameRank : sql<number>`0`,
      })
      .from(users)
      .where(and(...filters))
      .orderBy(field === "email" ? asc(users.id) : asc(usernameRank), asc(users.id))
      .limit(pageSize + 1);
    const page = toCursorPage(rows, pageSize, (user) =>
      field === "email" ? user.id : encodeSearchCursor(user.rank, user.id),
    );
    return { ...page, items: page.items.map(({ rank: _rank, ...user }) => user) };
  }

  async create(data: NewUser): Promise<UserProfile> {
    const [result] = await this.db
      .insert(users)
      .values({
        ...data,
        email: data.email.toLowerCase().trim(),
        username: data.username.toLowerCase().trim(),
      })
      .returning(profileColumns);
    return result;
  }

  async updatePasswordHash(
    id: string,
    hash: string,
    expectedHash?: string,
  ): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      const updated = await tx
        .update(users)
        .set({
          passwordHash: hash,
          authVersion: sql`${users.authVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(users.id, id),
            isNull(users.deletedAt),
            expectedHash === undefined ? undefined : eq(users.passwordHash, expectedHash),
          ),
        )
        .returning({ id: users.id, authVersion: users.authVersion });
      if (updated.length === 0) return null;
      await tx.delete(authSessions).where(eq(authSessions.userId, id));
      await tx.execute(sql`select pg_notify(${AUTH_REVOCATION_CHANNEL}, ${`u:${id}`})`);
      return updated[0].authVersion - 1;
    });
  }

  async updateProfile(
    id: string,
    data: Partial<Pick<User, "fullName" | "avatarUrl" | "bio" | "phone">>,
  ): Promise<UserProfile | null> {
    const [result] = await this.db
      .update(users)
      .set({ ...data, updatedAt: sql`now()` })
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .returning(profileColumns);
    return result ?? null;
  }

  async updateLastSeen(id: string, _lastSeenAt?: Date): Promise<void> {
    await this.db
      .update(users)
      .set({ lastSeenAt: sql`now()` })
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
  }

  async softDelete(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(users.id, id));
      await tx.execute(sql`select pg_notify(${AUTH_REVOCATION_CHANNEL}, ${`u:${id}`})`);
    });
  }
}
