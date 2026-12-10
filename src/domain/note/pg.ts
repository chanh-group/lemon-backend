import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import type { DrizzleDb } from "../../configs/database.js";
import { friendships } from "../friend/schema.js";
import type { UserSummary } from "../user/dto/response.js";
import { users } from "../user/schema.js";
import { notes, type Note } from "./schema.js";
import type { NoteRepository } from "./repository.js";

// All seven fields are used by the Note DTO and feed.
const noteColumns = {
  id: notes.id,
  userId: notes.userId,
  content: notes.content,
  background: notes.background,
  createdAt: notes.createdAt,
  updatedAt: notes.updatedAt,
  expiresAt: notes.expiresAt,
};

@Injectable()
export class NotePgRepository implements NoteRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async upsert(
    userId: string,
    data: { content: string; background?: string | null; expiresAt: Date },
  ): Promise<Note> {
    const [row] = await this.db
      .insert(notes)
      .values({
        userId,
        content: data.content,
        background: data.background ?? null,
        expiresAt: data.expiresAt,
      })
      .onConflictDoUpdate({
        target: notes.userId,
        set: {
          content: data.content,
          background: data.background ?? null,
          expiresAt: data.expiresAt,
          updatedAt: sql`now()`,
        },
      })
      .returning(noteColumns);
    return row;
  }

  async findActiveByUserId(userId: string): Promise<Note | null> {
    const rows = await this.db
      .select(noteColumns)
      .from(notes)
      .where(and(eq(notes.userId, userId), gt(notes.expiresAt, sql`now()`)))
      .limit(1);

    return rows[0] ?? null;
  }

  async findActiveFeedByUserIds(userIds: string[]): Promise<{ note: Note; user: UserSummary }[]> {
    if (userIds.length === 0) return [];

    return await this.db
      .select({
        note: noteColumns,
        user: {
          id: users.id,
          username: users.username,
          fullName: users.fullName,
          avatarUrl: users.avatarUrl,
        },
      })
      .from(notes)
      .innerJoin(users, eq(notes.userId, users.id))
      .where(and(inArray(notes.userId, userIds), gt(notes.expiresAt, sql`now()`)))
      .orderBy(desc(notes.updatedAt), desc(notes.id));
  }

  async getFriendUserIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .select({
        userLow: friendships.userLow,
        userHigh: friendships.userHigh,
      })
      .from(friendships)
      .where(
        and(
          eq(friendships.status, "ACCEPTED"),
          or(eq(friendships.userLow, userId), eq(friendships.userHigh, userId)),
        ),
      );

    return rows.map((r) => (r.userLow === userId ? r.userHigh : r.userLow));
  }

  async deleteByUserId(userId: string): Promise<boolean> {
    const result = await this.db
      .delete(notes)
      .where(eq(notes.userId, userId))
      .returning({ id: notes.id });
    return result.length > 0;
  }

  async findExpiredIds(limit: number): Promise<string[]> {
    const rows = await this.db
      .select({ id: notes.id })
      .from(notes)
      .where(lt(notes.expiresAt, sql`now()`))
      .orderBy(asc(notes.expiresAt))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  async deleteByIds(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db
      .delete(notes)
      .where(inArray(notes.id, ids))
      .returning({ id: notes.id });
    return rows.length;
  }
}
