import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import request from "supertest";
import { AppModule } from "../../src/app.js";
import * as schema from "../../src/configs/schema.js";
import { JWT_CONFIG } from "../../src/domain/auth/constants.js";
import type { JwtConfig } from "../../src/domain/auth/jwt.js";
import { ErrorFilter } from "../../src/middleware/error-filter.js";
import { standardSchemaPipe } from "../../src/utils/validation.js";
import { canonicalPair } from "../../src/domain/shared.js";
import { AccessToken } from "livekit-server-sdk";
import { RealtimeService } from "../../src/domain/realtime/service.js";
import { UserService } from "../../src/domain/user/service.js";
import { get_env } from "../../src/helpers/index.js";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("Block/Unblock HTTP contracts", () => {
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  const actor = uuid(),
    peer = uuid(),
    conversationId = uuid(),
    callId = uuid();
  const [low, high] = canonicalPair(actor, peer);
  const extraCallIds: string[] = [];
  let app: INestApplication, actorToken: string, peerToken: string, mediaToken: string;
  beforeAll(async () => {
    await db.insert(schema.users).values(
      [actor, peer].map((id) => ({
        id,
        email: `${id}@example.test`,
        username: `a${id.replaceAll("-", "").slice(-18)}`,
        fullName: "API fixture",
        authVersion: 0,
      })),
    );
    await db
      .insert(schema.conversations)
      .values({ id: conversationId, kind: "DIRECT", directKey: `${low}:${high}` });
    await db
      .insert(schema.conversationParticipants)
      .values(
        [actor, peer].map((userId) => ({ conversationId, userId, historyBoundaryWasEmpty: true })),
      );
    await db.insert(schema.friendships).values({
      requesterId: actor,
      addresseeId: peer,
      userLow: low,
      userHigh: high,
      status: "ACCEPTED",
    });
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new ErrorFilter());
    app.useGlobalPipes(standardSchemaPipe());
    await app.init();
    const tokens = await Promise.all(
      [actor, peer].map(async (id) => {
        const session = uuid();
        await db
          .insert(schema.authSessions)
          .values({ id: session, userId: id, expiresAt: new Date(Date.now() + 600000) });
        return module.get<JwtConfig>(JWT_CONFIG).signAccessToken(id, 0, session);
      }),
    );
    [actorToken, peerToken] = tokens as [string, string];
    await db.insert(schema.calls).values({
      id: callId,
      conversationId,
      callerId: actor,
      calleeId: peer,
      media: "VOICE",
      status: "ACCEPTED",
      answeredAt: new Date(),
    });
    const token = new AccessToken(get_env("LIVEKIT_API_KEY"), get_env("LIVEKIT_API_SECRET"), {
      identity: actor,
      ttl: 60,
    });
    token.addGrant({ roomJoin: true, room: callId });
    mediaToken = await token.toJwt();
  });
  afterAll(async () => {
    try {
      await app?.close();
      await db
        .delete(schema.callCleanupJobs)
        .where(inArray(schema.callCleanupJobs.callId, [callId, ...extraCallIds]));
      await db.delete(schema.conversations).where(eq(schema.conversations.id, conversationId));
      await db.delete(schema.users).where(inArray(schema.users.id, [actor, peer]));
    } finally {
      await pool.end();
    }
  });

  it("returns viewer snapshots from list/detail/search and validates media JWTs", async () => {
    const api = request(app.getHttpServer());
    const conversation = await api
      .get(`/api/conversations/${conversationId}`)
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    expect(conversation.body.data.relationship.state).toBe("FRIENDS");
    const list = await api
      .get("/api/calls?limit=20")
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    expect(
      list.body.data.items.find((item: { id: string }) => item.id === callId).relationship
        .permissions.startCall,
    ).toBe(true);
    const friends = await api
      .get("/api/friends")
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    expect(friends.body.data.items[0].relationship.state).toBe("FRIENDS");
    await api.get("/api/calls/media-admission").expect(401);
    await api.get("/api/calls/media-admission").query({ access_token: actorToken }).expect(401);
    await api.get("/api/calls/media-admission").query({ access_token: mediaToken }).expect(200);
  });

  it("keeps readable history/mark-read after Block, denies writes/token, and only the owner can unblock", async () => {
    const api = request(app.getHttpServer());
    const sent = await api
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${peerToken}`)
      .send({ body: "before", clientMsgId: uuid() })
      .expect(201);
    const messageId = sent.body.data.id;
    const blocked = await api
      .post(`/api/friends/${peer}/block`)
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    expect(blocked.body.data).toMatchObject({
      state: "BLOCKED_BY_ME",
      permissions: { sendMessage: false, unblock: true },
    });
    const id = blocked.body.data.ownBlockId;
    await api
      .get(`/api/conversations/${conversationId}`)
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    await api
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    const readEvent = vi.spyOn(app.get(RealtimeService), "emitReadUpdated");
    await api
      .post(`/api/conversations/${conversationId}/read`)
      .set("Authorization", `Bearer ${actorToken}`)
      .send({ lastReadMessageId: messageId })
      .expect(200);
    expect(readEvent).not.toHaveBeenCalled();
    readEvent.mockRestore();
    const denied = await api
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${peerToken}`)
      .send({ body: "after", clientMsgId: uuid() })
      .expect(403);
    expect(denied.body.code).toBe("CONTACT_UNAVAILABLE");
    await api.get("/api/calls/media-admission").query({ access_token: mediaToken }).expect(403);
    await api
      .delete(`/api/friends/${peer}/block`)
      .set("Authorization", `Bearer ${actorToken}`)
      .send({})
      .expect(422);
    await api
      .delete(`/api/friends/${actor}/block`)
      .set("Authorization", `Bearer ${peerToken}`)
      .send({ expectedBlockId: id })
      .expect(200);
    const stillBlocked = await api
      .get(`/api/friends/${peer}/relationship`)
      .set("Authorization", `Bearer ${actorToken}`)
      .expect(200);
    expect(stillBlocked.body.data.ownBlockId).toBe(id);
    const cleared = await api
      .delete(`/api/friends/${peer}/block`)
      .set("Authorization", `Bearer ${actorToken}`)
      .send({ expectedBlockId: id })
      .expect(200);
    expect(cleared.body.data.state).toBe("NONE");
    expect(cleared.body.data.permissions.sendMessage).toBe(false);
  });
  it("does not emit accepted credentials when Block wins while profile lookup is delayed", async () => {
    const lateCallId = uuid();
    extraCallIds.push(lateCallId);
    await db.insert(schema.friendships).values({
      requesterId: actor,
      addresseeId: peer,
      userLow: low,
      userHigh: high,
      status: "ACCEPTED",
    });
    await db.insert(schema.calls).values({
      id: lateCallId,
      conversationId,
      callerId: actor,
      calleeId: peer,
      media: "VOICE",
      status: "RINGING",
    });
    const users = app.get(UserService),
      original = users.findSummaryById.bind(users);
    let release!: () => void;
    const gate = new Promise<void>((yes) => {
      release = yes;
    });
    const spy = vi.spyOn(users, "findSummaryById").mockImplementation(async (id) => {
      await gate;
      return original(id);
    });
    const pending = request(app.getHttpServer())
      .post(`/api/calls/${lateCallId}/accept`)
      .set("Authorization", `Bearer ${peerToken}`)
      .send({})
      .then((result) => result);
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      await request(app.getHttpServer())
        .post(`/api/friends/${peer}/block`)
        .set("Authorization", `Bearer ${actorToken}`)
        .expect(200);
      release();
      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.body.code).toBe("CONTACT_UNAVAILABLE");
      expect(response.body).not.toHaveProperty("data.livekit");
      const [call] = await db
        .select({ status: schema.calls.status })
        .from(schema.calls)
        .where(eq(schema.calls.id, lateCallId));
      expect(call?.status).toBe("COMPLETED");
    } finally {
      release();
      spy.mockRestore();
      await pending;
    }
  });
});
