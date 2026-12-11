import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserPgRepository } from "../../src/domain/user/pg.js";
import { users } from "../../src/domain/user/schema.js";
import * as schema from "../../src/configs/schema.js";
import { BusinessError } from "../../src/utils/errors/business.js";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../../src/app.js";
import { ErrorFilter } from "../../src/middleware/error-filter.js";
import { standardSchemaPipe } from "../../src/utils/validation.js";
import { JWT_CONFIG } from "../../src/domain/auth/constants.js";
import type { JwtConfig } from "../../src/domain/auth/jwt.js";
import { MessagePgRepository } from "../../src/domain/message/pg.js";
import { ConversationPgRepository } from "../../src/domain/conversation/pg.js";
import { AuthSessionPgRepository } from "../../src/domain/auth/pg.js";

describe("user search and projections on PostgreSQL", () => {
  const pool = new Pool({ connectionString: process.env["TEST_DATABASE_URL"] });
  const queries: Array<{ query: string; params: unknown[] }> = [];
  const db = drizzle(pool, {
    schema,
    logger: {
      logQuery: (query, params) => {
        queries.push({ query, params });
      },
    },
  });
  const repo = new UserPgRepository(db);
  const messageRepo = new MessagePgRepository(db);
  const conversationRepo = new ConversationPgRepository(db);
  const sessionRepo = new AuthSessionPgRepository(db);
  const conversationId = uuid();
  const groupIds: string[] = [];
  const cleanupKey = `fixture/${uuid()}/quote'_%\\;--`;
  const prefix = `q${Date.now().toString(36)}`;
  const names = ["nam_hai_a", "nam_hai", "nam_hai_b", "namxhai"];
  const fixtures = names.map((name, i) => ({
    id: uuid(),
    email: `${prefix}_${name}@example.test`,
    username: `${prefix}_${name}`,
    fullName: `Fixture ${i}`,
    passwordHash: "fixture-hash",
    authVersion: 7,
  }));
  const bulkPrefix = `bulk${Date.now().toString(36)}`;
  const bulk = Array.from({ length: 25 }, (_, i) => ({
    id: uuid(),
    email: `${bulkPrefix}${i}@example.test`,
    username: `${bulkPrefix}${i}`,
    fullName: `Bulk fixture ${i}`,
  }));
  let app: INestApplication;
  let token: string;
  let outsiderToken: string;

  beforeAll(async () => {
    await db.insert(users).values([...fixtures, ...bulk]);
    await db
      .insert(schema.conversations)
      .values({ id: conversationId, kind: "GROUP", title: "Projection fixture" });
    await db
      .insert(schema.conversationParticipants)
      .values(
        fixtures
          .slice(0, 2)
          .map((user) => ({ conversationId, userId: user.id, historyBoundaryWasEmpty: true })),
      );
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new ErrorFilter());
    app.useGlobalPipes(standardSchemaPipe());
    await app.init();
    const sessionId = uuid();
    await db.insert(schema.authSessions).values({
      id: sessionId,
      userId: fixtures[0]!.id,
      expiresAt: new Date(Date.now() + 600_000),
    });
    token = await module.get<JwtConfig>(JWT_CONFIG).signAccessToken(fixtures[0]!.id, 7, sessionId);
    const outsiderSession = uuid();
    await db.insert(schema.authSessions).values({
      id: outsiderSession,
      userId: fixtures[3]!.id,
      expiresAt: new Date(Date.now() + 600_000),
    });
    outsiderToken = await module
      .get<JwtConfig>(JWT_CONFIG)
      .signAccessToken(fixtures[3]!.id, 7, outsiderSession);
  });
  afterAll(async () => {
    await app?.close();
    await db
      .delete(schema.messageCleanupJobs)
      .where(eq(schema.messageCleanupJobs.objectKey, cleanupKey));
    await db
      .delete(schema.conversations)
      .where(inArray(schema.conversations.id, [conversationId, ...groupIds]));
    await db.delete(users).where(
      inArray(
        users.id,
        [...fixtures, ...bulk].map((row) => row.id),
      ),
    );
    await pool.end();
  });

  it("returns every underscore match across ranked pages and keeps exact matches first", async () => {
    const query = `${prefix}_nam_hai`;
    const all = await repo.search(query, "username", undefined, undefined, 50);
    let cursor: string | undefined;
    const ids: string[] = [];
    do {
      const page = await repo.search(query, "username", undefined, cursor, 1);
      ids.push(...page.items.map((row) => row.id));
      expect(ids.length).toBeLessThanOrEqual(fixtures.length);
      cursor = page.nextCursor;
    } while (cursor);
    expect(all.items[0]?.username).toBe(query);
    expect(ids).toEqual(all.items.map((row) => row.id));
    expect(ids).toHaveLength(3);
  });

  it("uses the email ID cursor on subsequent pages", async () => {
    const all = await repo.search(prefix, "email", undefined, undefined, 50);
    const first = await repo.search(prefix, "email", undefined, undefined, 1);
    const rest = await repo.search(prefix, "email", undefined, first.nextCursor, 50);
    expect([...first.items, ...rest.items]).toEqual(all.items);
  });

  it.each(["' OR 1=1 --", "%", "\\", "'; SELECT pg_sleep(10); --"])(
    "treats %s as search data",
    async (query) => {
      expect((await repo.search(query, "username", undefined, undefined, 50)).items).toEqual([]);
      expect(await repo.findByIdentifier(query)).toBeNull();
      expect((await repo.search(prefix, "email", undefined, undefined, 50)).items).toHaveLength(4);
    },
  );

  it("returns only the fields needed by each user lookup", async () => {
    const user = fixtures[0]!;
    const profile = await repo.findById(user.id);
    expect(Object.keys(profile!).sort()).toEqual(
      [
        "id",
        "email",
        "username",
        "fullName",
        "avatarUrl",
        "bio",
        "phone",
        "emailVerifiedAt",
        "lastSeenAt",
        "createdAt",
        "updatedAt",
      ].sort(),
    );
    expect(await repo.findByEmail(user.email)).toEqual({ id: user.id });
    expect(await repo.findByUsername(user.username)).toEqual({ id: user.id });
    expect(await repo.findIdentityById(user.id)).toEqual({ id: user.id });
    expect(await repo.findByIds([user.id, user.id])).toEqual([{ id: user.id, isActive: true }]);
    expect(await repo.findSummaryById(user.id)).toEqual({
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      avatarUrl: null,
    });
    expect(await repo.findPasswordById(user.id)).toEqual({
      id: user.id,
      passwordHash: user.passwordHash,
    });
    const publicProfile = {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      avatarUrl: null,
      bio: null,
    };
    expect(await repo.findPublicByEmail(user.email)).toEqual(publicProfile);
    expect(await repo.findPublicByUsername(user.username)).toEqual(publicProfile);
    expect(await repo.findByIdentifier(user.username)).toEqual({
      ...profile,
      passwordHash: user.passwordHash,
      authVersion: 7,
      isActive: true,
    });
    const updated = await repo.updateProfile(user.id, { bio: "A fixture profile" });
    expect(updated).toEqual({ ...profile, bio: "A fixture profile", updatedAt: expect.any(Date) });
  });

  it("keeps missing and deleted users out of the projected lookup results", async () => {
    const user = fixtures[3]!;
    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, user.id));
    try {
      expect(await repo.findById(user.id)).toBeNull();
      expect(await repo.findSummaryById(user.id)).toBeNull();
      expect(await repo.findPasswordById(user.id)).toBeNull();
      expect(await repo.findByIdentifier(user.email)).toBeNull();
      expect(await repo.findByIds([user.id])).toEqual([]);
      expect(await repo.findPublicByUsername(user.username)).toBeNull();
      expect(await repo.findIdentityById(uuid())).toBeNull();
    } finally {
      await db.update(users).set({ deletedAt: null }).where(eq(users.id, user.id));
    }
  });

  it("skips SQL for an empty batch and preserves inactive accounts while excluding deleted ones", async () => {
    const inactive = fixtures[1]!;
    const deleted = fixtures[2]!;
    const before = queries.length;
    expect(await repo.findByIds([])).toEqual([]);
    expect(queries).toHaveLength(before);
    await db.update(users).set({ isActive: false }).where(eq(users.id, inactive.id));
    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, deleted.id));
    try {
      const rows = await repo.findByIds([inactive.id, deleted.id, inactive.id, uuid()]);
      expect(rows).toEqual([{ id: inactive.id, isActive: false }]);
      expect(await repo.findIdentityById(inactive.id)).toEqual({ id: inactive.id });
      expect(await repo.findIdentityById(deleted.id)).toBeNull();
      expect(await repo.findByEmail(deleted.email)).toBeNull();
      expect(await repo.findByUsername(deleted.username)).toBeNull();
      expect(await repo.findPublicByEmail(deleted.email)).toBeNull();
    } finally {
      await db.update(users).set({ isActive: true }).where(eq(users.id, inactive.id));
      await db.update(users).set({ deletedAt: null }).where(eq(users.id, deleted.id));
    }
  });

  it("returns null from every lookup for a missing user without leaking an unrelated profile", async () => {
    const missing = uuid();
    expect(await repo.findById(missing)).toBeNull();
    expect(await repo.findIdentityById(missing)).toBeNull();
    expect(await repo.findSummaryById(missing)).toBeNull();
    expect(await repo.findPasswordById(missing)).toBeNull();
    expect(await repo.findByIds([missing])).toEqual([]);
    const name = `missing_${missing}`;
    expect(await repo.findByEmail(`${name}@example.test`)).toBeNull();
    expect(await repo.findByUsername(name)).toBeNull();
    expect(await repo.findPublicByEmail(`${name}@example.test`)).toBeNull();
    expect(await repo.findPublicByUsername(name)).toBeNull();
    expect(await repo.findByIdentifier(name)).toBeNull();
    expect(await repo.updateProfile(missing, { bio: "Must not affect any user" })).toBeNull();
    expect(await repo.findSummaryById(fixtures[0]!.id)).toMatchObject({ id: fixtures[0]!.id });
  });

  it("reads socket auth in one query and rejects expired, foreign, inactive and deleted session states", async () => {
    const user = fixtures[2]!;
    const activeSessionId = uuid();
    const expiredSessionId = uuid();
    await db.insert(schema.authSessions).values([
      { id: activeSessionId, userId: user.id, expiresAt: new Date(Date.now() + 600_000) },
      { id: expiredSessionId, userId: user.id, expiresAt: new Date(Date.now() - 60_000) },
    ]);
    try {
      const start = queries.length;
      expect(await sessionRepo.findAuthState(user.id, activeSessionId)).toEqual({
        isActive: true,
        authVersion: 7,
        sessionActive: true,
      });
      expect(queries).toHaveLength(start + 1);
      expect(queries.at(-1)!.query).not.toMatch(/password_hash|google_id|full_name/);
      expect(await sessionRepo.findAuthState(user.id, expiredSessionId)).toMatchObject({
        sessionActive: false,
      });
      expect(await sessionRepo.findAuthState(fixtures[0]!.id, activeSessionId)).toMatchObject({
        sessionActive: false,
      });
      expect(await sessionRepo.findAuthState(user.id, uuid())).toMatchObject({
        sessionActive: false,
      });
      await db.update(users).set({ isActive: false, authVersion: 8 }).where(eq(users.id, user.id));
      expect(await sessionRepo.findAuthState(user.id, activeSessionId)).toEqual({
        isActive: false,
        authVersion: 8,
        sessionActive: true,
      });
      await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, user.id));
      expect(await sessionRepo.findAuthState(user.id, activeSessionId)).toBeNull();
      expect(await sessionRepo.findAuthState(uuid(), activeSessionId)).toBeNull();
    } finally {
      await db
        .update(users)
        .set({ isActive: true, authVersion: 7, deletedAt: null })
        .where(eq(users.id, user.id));
      await db
        .delete(schema.authSessions)
        .where(inArray(schema.authSessions.id, [activeSessionId, expiredSessionId]));
    }
  });

  it.each(["%", "_", "\\", "Đặng"])("escapes literal %s in full-name searches", async (literal) => {
    const user = fixtures[3]!;
    const fullName = `Fixture ${literal}`;
    await db.update(users).set({ fullName }).where(eq(users.id, user.id));
    try {
      const page = await repo.search(`Fixture ${literal}`, "username", undefined, undefined, 50);
      expect(page.items.map((row) => row.id)).toEqual([user.id]);
      const last = queries.at(-1)!;
      expect(last.query).not.toContain(fullName);
      expect(
        last.params.some(
          (param) => typeof param === "string" && param.includes(literal.toLowerCase()),
        ),
      ).toBe(true);
    } finally {
      await db.update(users).set({ fullName: user.fullName }).where(eq(users.id, user.id));
    }
  });

  it("binds injection-shaped identifiers separately from SQL and reads no login secrets in profile queries", async () => {
    const identifier = "' OR 1=1 --";
    expect(await repo.findByEmail(identifier)).toBeNull();
    const query = queries.at(-1)!;
    expect(query.params).toContain(identifier.toLowerCase());
    expect(query.query).not.toContain(identifier);
    await repo.findById(fixtures[0]!.id);
    const profileQuery = queries.at(-1)!;
    expect(profileQuery.query).not.toMatch(/password_hash|auth_version|google_id/);
    expect((await repo.search(prefix, "email", undefined, undefined, 50)).items).toHaveLength(4);
  });

  it("preserves HTTP profile fields, public lookups and search pagination above the default page size", async () => {
    const get = (path: string) =>
      request(app.getHttpServer()).get(path).set("Authorization", `Bearer ${token}`);
    const profile = await get("/api/auth/me").expect(200);
    expect(profile.body.data.id).toBe(fixtures[0]!.id);
    expect(profile.body.data).not.toHaveProperty("passwordHash");
    expect(profile.body.data).not.toHaveProperty("authVersion");
    const publicProfile = await get(`/api/users/by-username/${fixtures[0]!.username}`).expect(200);
    expect(Object.keys(publicProfile.body.data).sort()).toEqual(
      ["id", "username", "fullName", "avatarUrl", "bio", "relationship"].sort(),
    );
    const first = await get(`/api/users/search?field=username&q=${bulkPrefix}`).expect(200);
    expect(first.body.items).toHaveLength(20);
    const second = await get(
      `/api/users/search?field=username&q=${bulkPrefix}&cursor=${first.body.nextCursor}`,
    ).expect(200);
    expect(second.body.items).toHaveLength(5);
    expect(
      new Set([...first.body.items, ...second.body.items].map((row: { id: string }) => row.id))
        .size,
    ).toBe(25);
    const invalid = Buffer.from("3:not-a-uuid").toString("base64url");
    const rejected = await get(
      `/api/users/search?field=username&q=${bulkPrefix}&cursor=${invalid}`,
    ).expect(400);
    expect(rejected.body.code).toBe("BAD_REQUEST");
    const malicious = await get(
      `/api/users/search?field=username&q=${encodeURIComponent("' OR 1=1 --")}`,
    ).expect(200);
    expect(malicious.body.items).toEqual([]);
  });

  it("rejects invalid ranks and UUIDs before executing a username cursor query", async () => {
    for (const value of ["4:" + uuid(), "-1:" + uuid(), "1:bad", "1:" + uuid() + ":extra"]) {
      const cursor = Buffer.from(value).toString("base64url");
      await expect(repo.search(prefix, "username", undefined, cursor, 1)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      } satisfies Partial<BusinessError>);
    }
  });

  it("keeps exact, username prefix, full-name prefix and contains ranks consistent across pages", async () => {
    const query = `${prefix}_rank`;
    const ranked = [
      { id: uuid(), email: `${query}0@example.test`, username: query, fullName: "Exact username" },
      {
        id: uuid(),
        email: `${query}1@example.test`,
        username: `${query}_suffix`,
        fullName: "Username prefix",
      },
      {
        id: uuid(),
        email: `${query}2@example.test`,
        username: `${prefix}_person`,
        fullName: `${query} Name`,
      },
      {
        id: uuid(),
        email: `${query}3@example.test`,
        username: `${prefix}_another`,
        fullName: `Contains ${query}`,
      },
    ];
    await db.insert(users).values(ranked);
    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let rank = 0; rank < ranked.length; rank += 1) {
        const page = await repo.search(query, "username", undefined, cursor, 1);
        expect(page.items).toHaveLength(1);
        seen.push(page.items[0]!.id);
        expect(page.items[0]).not.toHaveProperty("rank");
        expect(page.hasMore).toBe(rank < ranked.length - 1);
        cursor = page.nextCursor;
        if (cursor)
          expect(Buffer.from(cursor, "base64url").toString().split(":")[0]).toBe(String(rank));
      }
      expect(seen).toEqual(ranked.map((user) => user.id));
    } finally {
      await db.delete(users).where(
        inArray(
          users.id,
          ranked.map((user) => user.id),
        ),
      );
    }
  });

  it("binds group replay input and returns the same group after a repeated creation request", async () => {
    const title = "Fixture '); SELECT pg_sleep(10); --";
    const input = {
      creatorId: fixtures[0]!.id,
      title,
      memberIds: [fixtures[1]!.id, fixtures[2]!.id],
      clientRequestId: uuid(),
      createRequestHash: "fixture_hash'--",
    };
    const start = queries.length;
    const created = await conversationRepo.createGroup(input);
    groupIds.push(created.conversation.id);
    const replay = await conversationRepo.createGroup(input);
    expect(created.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(replay.conversation.id).toBe(created.conversation.id);
    expect(created.conversation.title).toBe(title);
    const groupQueries = queries.slice(start);
    expect(groupQueries.some((row) => row.params.includes(title))).toBe(true);
    expect(groupQueries.every((row) => !row.query.includes(title))).toBe(true);
    expect(await repo.findByIds(fixtures.map((user) => user.id))).toHaveLength(4);
  });

  it("preserves private hides for both live rows and tombstones with bounded projected reply data", async () => {
    const author = fixtures[0]!.id;
    const viewer = fixtures[1]!.id;
    const body = "Literal text ' OR 1=1 --";
    const created = await messageRepo.createMessageWithConversationUpdate({
      conversationId,
      senderId: author,
      body,
    });
    const message = created.message;
    expect(
      (await messageRepo.findTimeline(conversationId, viewer)).items.map((row) => row.id),
    ).toContain(message.id);
    const start = queries.length;
    await messageRepo.hideForUser(message.id, viewer);
    expect(
      (await messageRepo.findTimeline(conversationId, viewer)).items.map((row) => row.id),
    ).not.toContain(message.id);
    expect(
      (await messageRepo.findTimeline(conversationId, author)).items.map((row) => row.id),
    ).toContain(message.id);
    await db.insert(schema.messageTombstones).values({
      id: message.id,
      conversationId,
      senderId: author,
      kind: "TEXT",
      contentCategory: "MESSAGE",
      createdAt: message.createdAt,
      deletedAt: new Date(),
    });
    await db.delete(schema.messages).where(eq(schema.messages.id, message.id));
    await expect(messageRepo.hideForUser(message.id, viewer)).resolves.toMatchObject({
      inserted: false,
    });
    const replies = await messageRepo.findReplyTargets(conversationId, [message.id], author);
    expect(replies).toEqual([
      expect.objectContaining({
        id: message.id,
        body: null,
        deletedAt: expect.any(Date),
        contentCategory: "MESSAGE",
      }),
    ]);
    expect(await messageRepo.findReplyTargets(conversationId, [message.id], viewer)).toEqual([]);
    expect(
      await messageRepo.findReplyTargets(conversationId, [message.id], fixtures[3]!.id),
    ).toEqual([]);
    const read = await messageRepo.findById(message.id);
    expect(read).toMatchObject({ id: message.id, body: null, deletedAt: expect.any(Date) });
    const branchQueries = queries
      .slice(start)
      .filter((row) => row.query.includes("SELECT record.id FROM"));
    expect(branchQueries.some((row) => row.query.includes("FROM messages record"))).toBe(true);
    expect(branchQueries.some((row) => row.query.includes("FROM message_tombstones record"))).toBe(
      true,
    );
    expect(
      branchQueries.every(
        (row) => row.params.includes(message.id) && !row.query.includes(message.id),
      ),
    ).toBe(true);
  });

  it("rejects injection-shaped message IDs and cursors over HTTP and enforces conversation membership", async () => {
    const payload = "' OR 1=1 --";
    const get = (path: string, accessToken = token) =>
      request(app.getHttpServer()).get(path).set("Authorization", `Bearer ${accessToken}`);
    await get(`/api/conversations/${encodeURIComponent(payload)}/messages`).expect(400);
    await get(
      `/api/conversations/${conversationId}/messages?cursor=${encodeURIComponent(payload)}`,
    ).expect(400);
    await get(`/api/conversations/${conversationId}/messages`, outsiderToken).expect(403);
    const allowed = await get(`/api/conversations/${conversationId}/messages`).expect(200);
    expect(allowed.body.data.items).toEqual(expect.any(Array));
    expect(await repo.findIdentityById(fixtures[0]!.id)).toEqual({ id: fixtures[0]!.id });
  });

  it("binds cleanup object keys and error strings without changing another job", async () => {
    const controlKey = `${cleanupKey}/control`;
    const reason = "storage '); UPDATE message_cleanup_jobs SET status='COMPLETE'; --";
    try {
      await messageRepo.queueCleanupCandidates("test-bucket", [cleanupKey, controlKey]);
      const jobs = await db
        .select({ id: schema.messageCleanupJobs.id, key: schema.messageCleanupJobs.objectKey })
        .from(schema.messageCleanupJobs)
        .where(inArray(schema.messageCleanupJobs.objectKey, [cleanupKey, controlKey]));
      const target = jobs.find((job) => job.key === cleanupKey)!;
      await db
        .update(schema.messageCleanupJobs)
        .set({ status: "PROCESSING", attempts: 1 })
        .where(eq(schema.messageCleanupJobs.id, target.id));
      const start = queries.length;
      await messageRepo.failCleanupJob(target.id, reason);
      const failure = queries.slice(start).find((row) => row.params.includes(reason));
      expect(failure).toBeDefined();
      expect(failure!.query).not.toContain(reason);
      expect(await messageRepo.hasLiveObjectReference("test-bucket", cleanupKey)).toBe(false);
      const states = await db
        .select({
          key: schema.messageCleanupJobs.objectKey,
          status: schema.messageCleanupJobs.status,
          lastError: schema.messageCleanupJobs.lastError,
        })
        .from(schema.messageCleanupJobs)
        .where(inArray(schema.messageCleanupJobs.objectKey, [cleanupKey, controlKey]));
      expect(states).toEqual(
        expect.arrayContaining([
          { key: cleanupKey, status: "FAILED", lastError: reason },
          { key: controlKey, status: "PENDING", lastError: null },
        ]),
      );
    } finally {
      await db
        .delete(schema.messageCleanupJobs)
        .where(inArray(schema.messageCleanupJobs.objectKey, [cleanupKey, controlKey]));
    }
  });
});
