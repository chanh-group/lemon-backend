import { INestApplication } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../../src/app.js";
import { DrizzleDb } from "../../src/configs/database.js";
import { users } from "../../src/domain/user/schema.js";
import { friendships } from "../../src/domain/friend/schema.js";
import { ErrorFilter } from "../../src/middleware/error-filter.js";
import { standardSchemaPipe } from "../../src/utils/validation.js";
import cookieParser from "cookie-parser";
import { v7 as uuidv7 } from "uuid";
import { and, eq, inArray } from "drizzle-orm";
import { conversations } from "../../src/domain/conversation/schema.js";
import { getDrizzleToken } from "@nestjs/drizzle";
import { JWT_CONFIG } from "../../src/domain/auth/constants.js";
import type { JwtConfig } from "../../src/domain/auth/jwt.js";
import { authSessions } from "../../src/domain/auth/schema.js";
import { REFRESH_TOKEN_EXPIRATION } from "../../src/utils/cache/constants.js";
import type { Redis } from "ioredis";
import { REDIS_CLIENT } from "../../src/utils/cache/store.js";
import { unreadCountKey } from "../../src/utils/cache/keys.js";

describe("Direct Chat 1-1 with Real JWT Auth (E2E)", () => {
  let app: INestApplication;
  let db: DrizzleDb;
  let jwtConfig: JwtConfig;

  const userA = uuidv7();
  const userB = uuidv7();
  let tokenA: string;
  let tokenB: string;

  let conversationId: string;
  let messageId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix("api");
    app.use(cookieParser());
    app.useGlobalPipes(standardSchemaPipe());
    app.useGlobalFilters(new ErrorFilter());
    await app.init();

    db = moduleFixture.get<DrizzleDb>(getDrizzleToken());
    jwtConfig = moduleFixture.get<JwtConfig>(JWT_CONFIG);

    tokenA = await jwtConfig.signAccessToken(userA, 0, userA);
    tokenB = await jwtConfig.signAccessToken(userB, 0, userB);

    const ts = Date.now();
    // Create isolated users and an accepted friendship for direct chat.
    await db
      .insert(users)
      .values([
        {
          id: userA,
          email: `test_a_${ts}@lemon.io`,
          username: `user_a_${ts}`,
          fullName: "User Alpha",
        },
        {
          id: userB,
          email: `test_b_${ts}@lemon.io`,
          username: `user_b_${ts}`,
          fullName: "User Beta",
        },
      ])
      .onConflictDoNothing();
    await db.insert(authSessions).values(
      [userA, userB].map((id) => ({
        id,
        userId: id,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRATION * 1000),
      })),
    );
    const [userLow, userHigh] = [userA, userB].sort();
    await db
      .insert(friendships)
      .values({ requesterId: userA, addresseeId: userB, userLow, userHigh, status: "ACCEPTED" });
  });

  afterAll(async () => {
    if (db) {
      if (conversationId) {
        await db.delete(conversations).where(eq(conversations.id, conversationId));
      }
      await db.delete(users).where(inArray(users.id, [userA, userB]));
    }
    if (app) await app.close();
  });

  // --- SECURITY TESTS (ZERO TRUST / NO x-user-id) ---

  it("POST /api/conversations/direct - should reject request without Authorization header with 401 UNAUTHORIZED", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .send({ targetUserId: userB })
      .expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("UNAUTHORIZED");
  });

  it("POST /api/conversations/direct - should reject spoofed x-user-id header without valid JWT with 401 UNAUTHORIZED", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("x-user-id", userA)
      .send({ targetUserId: userB })
      .expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("UNAUTHORIZED");
  });

  it("POST /api/conversations/direct - should reject invalid JWT token with 401 UNAUTHORIZED", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", "Bearer invalid-jwt-token")
      .send({ targetUserId: userB })
      .expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("UNAUTHORIZED");
  });

  it("POST /api/conversations/direct - should reject Refresh Token used as Bearer token with 401 UNAUTHORIZED", async () => {
    const refreshToken = await jwtConfig.signRefreshToken(userA, uuidv7(), 0, userA);
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${refreshToken}`)
      .send({ targetUserId: userB })
      .expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("UNAUTHORIZED");
  });

  it("GET /api/conversations/:id - should reject non-UUID route param with 400 Bad Request", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/conversations/invalid-not-uuid")
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  // --- CHAT 1-1 CORE FLOW WITH JWT BEARER TOKENS ---

  it("POST /api/conversations/direct - should create or get a direct conversation with Bearer token", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ targetUserId: userB })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Cuộc trò chuyện sẵn sàng");
    expect(res.body.data).toBeDefined();
    expect(res.body.data.kind).toBe("DIRECT");
    expect(res.body.data.partner.id).toBe(userB);
    expect(res.body.data.directKey).toBeUndefined();
    expect(res.body.data.lastReadMessageId).toBeUndefined();
    expect(typeof res.body.data.unreadCount).toBe("number");

    conversationId = res.body.data.id;
  });

  it("POST /api/conversations/direct - idempotent: calling again returns the same conversation", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ targetUserId: userB })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Cuộc trò chuyện sẵn sàng");
    expect(res.body.data.id).toBe(conversationId);
  });

  it("POST /api/conversations/direct - localizes the success message from accept-language", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("accept-language", "en")
      .send({ targetUserId: userB })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Conversation ready");
    expect(res.body.data.id).toBe(conversationId);
  });

  it("GET /api/conversations - should list conversations in inbox", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("OK");
    expect(Array.isArray(res.body.data.items)).toBe(true);
    expect(typeof res.body.data.hasMore).toBe("boolean");
    const found = res.body.data.items.find((c: { id: string }) => c.id === conversationId);
    expect(found).toBeDefined();
  });

  it("POST /api/conversations/:id/messages - should send a message with Bearer token", async () => {
    const clientMsgId = uuidv7();
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        body: "Xin chao tu User Alpha qua JWT!",
        clientMsgId,
        kind: "TEXT",
      })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Đã gửi tin nhắn");
    expect(res.body.data.body).toBe("Xin chao tu User Alpha qua JWT!");
    expect(res.body.data.senderId).toBe(userA);
    expect(res.body.data.clientMsgId).toBe(clientMsgId);

    messageId = res.body.data.id;

    // Test idempotency with clientMsgId
    const retryRes = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        body: "Xin chao tu User Alpha qua JWT!",
        clientMsgId,
        kind: "TEXT",
      })
      .expect(201);

    expect(retryRes.body.message).toBe("Đã gửi tin nhắn");
    expect(retryRes.body.data.id).toBe(messageId);
  });

  it("rebuilds unread when a stale Redis write arrives after new messages or a revoke", async () => {
    const redis = app.get<Redis>(REDIS_CLIENT);
    const key = unreadCountKey(userB, conversationId);
    const getUnread = async () => {
      const response = await request(app.getHttpServer())
        .get(`/api/conversations/${conversationId}`)
        .set("Authorization", `Bearer ${tokenB}`)
        .expect(200);
      return response.body.data.unreadCount as number;
    };
    const send = async (body: string) => {
      const response = await request(app.getHttpServer())
        .post(`/api/conversations/${conversationId}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ body, kind: "TEXT", clientMsgId: uuidv7() })
        .expect(201);
      return response.body.data.id as string;
    };

    const baseline = await getUnread();
    const first = await send("revision race first");
    expect(await getUnread()).toBe(baseline + 1);
    const stale = await redis.get(key);
    expect(stale).not.toBeNull();
    const second = await send("revision race second");
    await redis.set(key, stale!, "EX", 60);
    expect(await getUnread()).toBe(baseline + 2);

    const staleBeforeRevoke = await redis.get(key);
    await request(app.getHttpServer())
      .delete(`/api/messages/${first}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);
    await redis.set(key, staleBeforeRevoke!, "EX", 60);
    expect(await getUnread()).toBe(baseline + 1);

    const staleBeforeRead = await redis.get(key);
    await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/read`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ lastReadMessageId: second })
      .expect(200);
    await redis.set(key, staleBeforeRead!, "EX", 60);
    expect(await getUnread()).toBe(0);
  });

  it("POST /api/conversations/:id/messages - should safely store and return HTML/XSS body without corruption", async () => {
    const xssPayload = "<script>alert('xss')</script>";
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        body: xssPayload,
        clientMsgId: uuidv7(),
        kind: "TEXT",
      })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Đã gửi tin nhắn");
    expect(res.body.data.body).toBe(xssPayload);
  });

  it("GET /api/conversations/:id/messages - should get message timeline", async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("OK");
    expect(res.body.data.items).toBeDefined();
    expect(res.body.data.items.length).toBeGreaterThan(0);
    const ids = res.body.data.items.map((m: { id: string }) => m.id);
    expect(ids).toContain(messageId);
    expect(
      res.body.data.items.find((m: { id: string }) => m.id === messageId).clientMsgId,
    ).toBeDefined();
    expect(typeof res.body.data.hasMore).toBe("boolean");

    const recipient = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(
      recipient.body.data.items.find((m: { id: string }) => m.id === messageId).clientMsgId,
    ).toBeUndefined();
  });

  it("hides a message only for the requesting participant, including after reloading the timeline", async () => {
    const sent = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Only one side will hide this", clientMsgId: uuidv7(), kind: "TEXT" })
      .expect(201);
    const hiddenId = sent.body.data.id as string;

    await request(app.getHttpServer())
      .delete(`/api/messages/${hiddenId}/for-me`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(204);
    await request(app.getHttpServer())
      .delete(`/api/messages/${hiddenId}/for-me`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(204);

    const sender = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);
    const recipient = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(sender.body.data.items.some((message: { id: string }) => message.id === hiddenId)).toBe(
      true,
    );
    expect(
      recipient.body.data.items.some((message: { id: string }) => message.id === hiddenId),
    ).toBe(false);
  });

  it("PATCH /api/messages/:id - should edit own message with Bearer token", async () => {
    const res = await request(app.getHttpServer())
      .patch(`/api/messages/${messageId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Noi dung da duoc chinh sua voi JWT!" })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Đã chỉnh sửa tin nhắn");
    expect(res.body.data.body).toBe("Noi dung da duoc chinh sua voi JWT!");
    expect(res.body.data.editedAt).not.toBeNull();
  });

  it("POST /api/conversations/:id/read - should mark conversation as read with Bearer token B", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/read`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ lastReadMessageId: messageId })
      .expect(200);

    expect(res.body).toEqual({ success: true, message: "Đã đánh dấu đã đọc" });
  });

  it("DELETE /api/messages/:id - should revoke message with Bearer token", async () => {
    const res = await request(app.getHttpServer())
      .delete(`/api/messages/${messageId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Đã thu hồi tin nhắn");
    expect(res.body.data.deletedAt).not.toBeNull();
    expect(res.body.data.body).toBeNull();
    expect(res.body.data.clientMsgId).toBeUndefined();

    const timeline = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    const tombstone = timeline.body.data.items.find(
      (message: { id: string }) => message.id === messageId,
    );
    expect(tombstone).toMatchObject({ body: null, storyPreview: null });
    expect(tombstone).not.toHaveProperty("attachments");
    expect(tombstone.deletedAt).not.toBeNull();
  });

  // --- EDGE CASES & AUTHORIZATION TESTS ---

  it("POST /api/conversations/direct - should reject self-chat with 400 CANNOT_CHAT_WITH_SELF", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ targetUserId: userA })
      .expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("CANNOT_CHAT_WITH_SELF");
  });

  it("POST /api/conversations/direct - should return 404 USER_NOT_FOUND if target user doesn't exist", async () => {
    const nonExistent = uuidv7();
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ targetUserId: nonExistent })
      .expect(404);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("USER_NOT_FOUND");
  });

  it("GET /api/conversations/:id/messages - should reject unauthorized non-member with 403 NOT_PARTICIPANT", async () => {
    const outsider = uuidv7();
    const name = `outsider${Date.now()}`;
    await db.insert(users).values({
      id: outsider,
      username: name,
      email: `${name}@example.test`,
      fullName: "Outsider",
    });
    await db.insert(authSessions).values({
      id: outsider,
      userId: outsider,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRATION * 1000),
    });
    try {
      const tokenOutsider = await jwtConfig.signAccessToken(outsider, 0, outsider);
      const res = await request(app.getHttpServer())
        .get(`/api/conversations/${conversationId}/messages`)
        .set("Authorization", `Bearer ${tokenOutsider}`)
        .expect(403);

      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe("NOT_PARTICIPANT");
    } finally {
      await db.delete(users).where(eq(users.id, outsider));
    }
  });

  it("POST /api/conversations/:id/messages - should reject request without clientMsgId with 422 VALIDATION_ERROR", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Valid body without clientMsgId" })
      .expect(422);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toContain("clientMsgId");
  });

  it("POST /api/conversations/:id/messages - should reject empty text message with 422 VALIDATION_ERROR", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "   ", clientMsgId: uuidv7() })
      .expect(422);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toBe("body: Nội dung tin nhắn văn bản không được để trống");
  });

  it("POST /api/conversations/:id/messages - should reject message longer than 4000 chars with 422 VALIDATION_ERROR", async () => {
    const longBody = "a".repeat(4001);
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: longBody, clientMsgId: uuidv7() })
      .expect(422);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toBe("body: Nội dung tin nhắn tối đa 4000 ký tự");
  });

  it("POST /api/conversations/:id/messages - should use Unicode code points for the body limit", async () => {
    const accepted = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "😀".repeat(4000), clientMsgId: uuidv7() })
      .expect(201);

    expect(accepted.body.success).toBe(true);
    expect(accepted.body.data.body).toBe("😀".repeat(4000));

    const rejected = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Accept-Language", "en")
      .send({ body: "😀".repeat(4001), clientMsgId: uuidv7() })
      .expect(422);

    expect(rejected.body.code).toBe("VALIDATION_ERROR");
    expect(rejected.body.message).toBe("body: Message body must be at most 4000 characters");
  });

  it("PATCH /api/messages/:id - should reject an edit beyond the Unicode body limit", async () => {
    const sent = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Editable message", clientMsgId: uuidv7() })
      .expect(201);

    const res = await request(app.getHttpServer())
      .patch(`/api/messages/${sent.body.data.id}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "😀".repeat(4001) })
      .expect(422);

    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toBe("body: Nội dung tin nhắn tối đa 4000 ký tự");
  });

  it("PATCH /api/messages/:id - should return 400 MESSAGE_REVOKED if message was already revoked", async () => {
    const res = await request(app.getHttpServer())
      .patch(`/api/messages/${messageId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Thử sửa tin đã thu hồi" })
      .expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("MESSAGE_REVOKED");
  });

  it("DELETE /api/messages/:id - returns the same tombstone when retried", async () => {
    const res = await request(app.getHttpServer())
      .delete(`/api/messages/${messageId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ id: messageId, body: null });
    expect(res.body.data.deletedAt).toBeTruthy();
  });

  it("PATCH /api/messages/:id - should reject editing by someone who is not the sender with 403 FORBIDDEN", async () => {
    // Send a fresh message from userA
    const sendRes = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Tin nhắn của User A", clientMsgId: uuidv7() })
      .expect(201);

    const freshMsgId = sendRes.body.data.id;

    // User B tries to edit User A's message
    const res = await request(app.getHttpServer())
      .patch(`/api/messages/${freshMsgId}`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ body: "User B muốn sửa tin này" })
      .expect(403);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("FORBIDDEN");
  });

  it("POST /api/conversations/direct - should reject invalid targetUserId format with 422 VALIDATION_ERROR", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/conversations/direct")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ targetUserId: "not-a-valid-uuid" })
      .expect(422);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toBe("targetUserId: targetUserId phải là định dạng UUID hợp lệ");
  });

  it("POST /api/conversations/:id/read - should reject invalid lastReadMessageId format with 422 VALIDATION_ERROR", async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/read`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ lastReadMessageId: "invalid-uuid" })
      .expect(422);

    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.message).toBe(
      "lastReadMessageId: lastReadMessageId phải là định dạng UUID hợp lệ",
    );
  });

  it("POST /api/conversations/:id/messages - clientMsgId idempotency returns existing message", async () => {
    const uniqueClientMsgId = uuidv7();
    const res1 = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Tin nhắn idempotent", clientMsgId: uniqueClientMsgId })
      .expect(201);

    const res2 = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Tin nhắn idempotent", clientMsgId: uniqueClientMsgId })
      .expect(201);

    expect(res1.body.data.id).toBe(res2.body.data.id);
  });

  it("DELETE /api/messages/:id - should expose the language-neutral revoked-message preview marker", async () => {
    const sendRes = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Tin nhắn sắp bị thu hồi", clientMsgId: uuidv7() })
      .expect(201);

    const targetMsgId = sendRes.body.data.id;

    // Revoke the message
    await request(app.getHttpServer())
      .delete(`/api/messages/${targetMsgId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    // Verify conversation inbox preview
    const convRes = await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);

    expect(convRes.body.data.lastMessagePreview).toBe("[message-revoked]");
  });

  it("keeps hide-for-me available after the direct friendship is blocked", async () => {
    const sent = await request(app.getHttpServer())
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ body: "Hide after block", clientMsgId: uuidv7() })
      .expect(201);
    const [userLow, userHigh] = [userA, userB].sort();
    await db
      .update(friendships)
      .set({ status: "BLOCKED" })
      .where(and(eq(friendships.userLow, userLow), eq(friendships.userHigh, userHigh)));

    await request(app.getHttpServer())
      .delete(`/api/messages/${sent.body.data.id}/for-me`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(204);
    await request(app.getHttpServer())
      .delete(`/api/messages/${sent.body.data.id}/for-me`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(204);
  });
});
