import { Logger } from "@nestjs/common";
import { TYPING_TTL_SECONDS } from "../../../../src/utils/cache/constants.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ChatGateway } from "../../../../src/domain/realtime/gateway.js";
import {
  CALL_DISCONNECT_HANDLER,
  GROUP_CALL_SOCKET_HANDLER,
  REDIS_DISCONNECT_GRACE_MS,
} from "../../../../src/domain/realtime/constants.js";
import type { JwtConfig } from "../../../../src/domain/auth/jwt.js";
import type { Redis } from "ioredis";
import type { Server, Socket } from "socket.io";
import { ids, snapshot } from "./fixtures.js";
import { IoAdapter } from "@nestjs/platform-socket.io";
import { EventEmitter } from "node:events";
import { from } from "rxjs";
import { SUBSCRIBE_EVENTS } from "../../../../src/domain/realtime/constants.js";
import type { CallMediaStateAck } from "../../../../src/domain/realtime/dto/response.js";

describe("ChatGateway", () => {
  let gateway: ChatGateway;
  let verifyAccessTokenMock: Mock;
  let dbSelectMock: Mock;
  let dbUpdateMock: Mock;
  let updateSetMock: Mock;
  let updateWhereMock: Mock;
  let redisPipelineMock: Mock;
  let redisSetMock: Mock;
  let redisDelMock: Mock;
  let pipelineSetMock: Mock;
  let pipelineZaddMock: Mock;
  let pipelineZremMock: Mock;
  let pipelineExpireMock: Mock;
  let redisTtlMock: Mock;
  let mockJwt: JwtConfig;
  let mockRedis: Redis;
  let activeConversationIdsMock: Mock;
  let isParticipantMock: Mock;
  let getParticipantUserIdsMock: Mock;
  let updateLastSeenMock: Mock;
  let findAuthStateMock: Mock;
  let revocationTrackMock: Mock;
  let moduleGetMock: Mock;

  const mockUserId = "0193a2b1-0000-7000-8000-000000000001";
  const mockConvId = "0193a2b1-0000-7000-8000-000000000010";
  const mockConvId2 = "0193a2b1-0000-7000-8000-000000000011";

  function makeDb(
    convRows: Array<{ conversationId: string }> = [
      { conversationId: mockConvId },
      { conversationId: mockConvId2 },
    ],
  ) {
    // handleConnection awaits the query directly; conv:join calls .limit(1).
    // A real Promise with an attached .limit serves both shapes.
    const whereResult = Object.assign(Promise.resolve(convRows), {
      limit: vi.fn().mockResolvedValue([{ conversationId: mockConvId }]),
    });

    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue(whereResult),
      }),
    };
  }

  beforeEach(() => {
    verifyAccessTokenMock = vi.fn();
    mockJwt = {
      verifyAccessToken: verifyAccessTokenMock,
    } as unknown as JwtConfig;

    dbSelectMock = vi.fn().mockImplementation(() => makeDb());
    activeConversationIdsMock = vi.fn().mockResolvedValue([mockConvId, mockConvId2]);
    isParticipantMock = vi.fn().mockResolvedValue(true);
    getParticipantUserIdsMock = vi.fn().mockResolvedValue([mockUserId, "other-user"]);
    updateLastSeenMock = vi.fn().mockResolvedValue(undefined);
    findAuthStateMock = vi
      .fn()
      .mockResolvedValue({ authVersion: 0, isActive: true, sessionActive: true });
    revocationTrackMock = vi.fn().mockReturnValue(vi.fn());

    updateWhereMock = vi.fn().mockResolvedValue(undefined);
    updateSetMock = vi.fn().mockReturnValue({ where: updateWhereMock });
    dbUpdateMock = vi.fn().mockReturnValue({ set: updateSetMock });

    pipelineSetMock = vi.fn().mockReturnThis();
    pipelineZaddMock = vi.fn().mockReturnThis();
    pipelineZremMock = vi.fn().mockReturnThis();
    pipelineExpireMock = vi.fn().mockReturnThis();
    redisPipelineMock = vi.fn().mockReturnValue({
      set: pipelineSetMock,
      zadd: pipelineZaddMock,
      zrem: pipelineZremMock,
      expire: pipelineExpireMock,
      exec: vi.fn().mockResolvedValue([]),
    });

    redisTtlMock = vi.fn().mockResolvedValue(-2);
    redisSetMock = vi.fn().mockResolvedValue("OK");
    redisDelMock = vi.fn().mockResolvedValue(1);
    mockRedis = {
      status: "ready",
      on: vi.fn(),
      pipeline: redisPipelineMock,
      set: redisSetMock,
      del: redisDelMock,
      ttl: redisTtlMock,
    } as unknown as Redis;

    moduleGetMock = vi.fn().mockReturnValue(undefined);

    gateway = new ChatGateway(
      {
        getActiveConversationIds: activeConversationIdsMock,
        isParticipant: isParticipantMock,
        canEmitTyping: vi.fn().mockResolvedValue(true),
        getParticipantUserIds: getParticipantUserIdsMock,
      } as unknown as import("../../../../src/domain/conversation/pg.js").ConversationPgRepository,
      {
        updateLastSeen: updateLastSeenMock,
      } as unknown as import("../../../../src/domain/user/service.js").UserService,
      mockJwt,
      mockRedis,
      { findAuthState: findAuthStateMock } as never,
      { track: revocationTrackMock } as never,
      { get: moduleGetMock } as never,
      { checkMixedLimit: vi.fn().mockResolvedValue(true) } as never,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  interface MockSocketHandle {
    client: Socket;
    joinMock: ReturnType<typeof vi.fn>;
    leaveMock: ReturnType<typeof vi.fn>;
    disconnectMock: ReturnType<typeof vi.fn>;
    emitMock: ReturnType<typeof vi.fn>;
    toMock: ReturnType<typeof vi.fn>;
    roomEmitMock: ReturnType<typeof vi.fn>;
  }

  function createMockSocket(overrides: {
    auth?: Record<string, any>;
    headers?: Record<string, string>;
  }): MockSocketHandle {
    const joinMock = vi.fn().mockResolvedValue(undefined);
    const leaveMock = vi.fn().mockResolvedValue(undefined);
    const disconnectMock = vi.fn();
    const emitMock = vi.fn();
    const roomEmitMock = vi.fn();
    const toMock = vi.fn().mockReturnValue({
      emit: roomEmitMock,
    });

    const client = {
      id: "socket-123",
      handshake: {
        auth: overrides.auth ?? {},
        headers: overrides.headers ?? {},
        query: {},
      },
      data: {},
      join: joinMock,
      leave: leaveMock,
      disconnect: disconnectMock,
      emit: emitMock,
      rooms: new Set([`conv:${mockConvId}`]),
      to: toMock,
    } as unknown as Socket;

    return {
      client,
      joinMock,
      leaveMock,
      disconnectMock,
      emitMock,
      toMock,
      roomEmitMock,
    };
  }

  function redisHandler(event: string): () => void {
    const entry = (mockRedis.on as unknown as Mock).mock.calls.find(([name]) => name === event);
    if (!entry) throw new Error(`no redis listener registered for "${event}"`);
    return entry[1] as () => void;
  }

  interface TrackedTimer {
    unref: Mock;
  }

  // Wraps the active setTimeout so each created timer's unref() call is spyable.
  function trackUnrefCalls(): { timers: TrackedTimer[]; restore: () => void } {
    const timers: TrackedTimer[] = [];
    const activeSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout");
    spy.mockImplementation(((handler: () => void, ms?: number) => {
      const handle = activeSetTimeout(handler, ms) as unknown as { unref?: () => unknown };
      const originalUnref = handle.unref?.bind(handle);
      const unrefMock: Mock = vi.fn(() => originalUnref?.());
      handle.unref = unrefMock as unknown as () => unknown;
      timers.push({ unref: unrefMock });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    return { timers, restore: () => spy.mockRestore() };
  }

  describe("handleConnection", () => {
    it("rejects sockets when the revocation listener is unavailable", async () => {
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        authVersion: 0,
        sid: mockConvId,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      revocationTrackMock.mockReturnValue(null);
      const { client, disconnectMock, emitMock } = createMockSocket({
        auth: { token: "valid-jwt" },
      });
      await gateway.handleConnection(client);
      expect(emitMock).toHaveBeenCalledWith("error", { code: "UNAVAILABLE" });
      expect(disconnectMock).toHaveBeenCalledWith(true);
      expect(findAuthStateMock).not.toHaveBeenCalled();
    });
    it("rejects a socket when the password has changed since its token was issued", async () => {
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      findAuthStateMock.mockResolvedValue({ authVersion: 1, isActive: true, sessionActive: true });
      const { client, disconnectMock, emitMock } = createMockSocket({
        auth: { token: "old-token" },
      });
      await gateway.handleConnection(client);
      expect(emitMock).toHaveBeenCalledWith("error", { code: "UNAUTHORIZED" });
      expect(disconnectMock).toHaveBeenCalledWith(true);
    });

    it("waits for authentication before processing an early room join", async () => {
      let finishAuthentication!: (value: { sub: string; authVersion: number; exp: number }) => void;
      verifyAccessTokenMock.mockReturnValue(
        new Promise((resolve) => {
          finishAuthentication = resolve;
        }),
      );
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      const connection = gateway.handleConnection(client);
      const join = gateway.handleJoinConversation(client, { conversationId: mockConvId });
      expect(isParticipantMock).not.toHaveBeenCalled();
      finishAuthentication({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });

      await connection;
      await expect(join).resolves.toEqual({ success: true, conversationId: mockConvId });
      await gateway.handleDisconnect(client);
      gateway.onApplicationShutdown();
    });

    it.each([
      { name: "missing account", state: null },
      { name: "inactive account", state: { isActive: false, authVersion: 0, sessionActive: true } },
      { name: "revoked session", state: { isActive: true, authVersion: 0, sessionActive: false } },
    ])("rejects a $name using the projected authentication state", async ({ state }) => {
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        sid: mockConvId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      findAuthStateMock.mockResolvedValue(state);
      const { client, emitMock, disconnectMock, joinMock } = createMockSocket({
        auth: { token: "token" },
      });
      await gateway.handleConnection(client);
      expect(findAuthStateMock).toHaveBeenCalledExactlyOnceWith(mockUserId, mockConvId);
      expect(emitMock).toHaveBeenCalledWith("error", { code: "UNAUTHORIZED" });
      expect(disconnectMock).toHaveBeenCalledWith(true);
      expect(joinMock).not.toHaveBeenCalled();
    });

    it("reports unavailable when the projected authentication query fails", async () => {
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        sid: mockConvId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      findAuthStateMock.mockRejectedValue(new Error("fixture database failure"));
      const { client, emitMock, disconnectMock } = createMockSocket({ auth: { token: "token" } });
      await gateway.handleConnection(client);
      expect(emitMock).toHaveBeenCalledWith("error", { code: "UNAVAILABLE" });
      expect(disconnectMock).toHaveBeenCalledWith(true);
    });

    it("disconnects the socket when its access token expires", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 10,
      });
      const { client, disconnectMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      await gateway.handleConnection(client);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(disconnectMock).toHaveBeenCalledWith(true);
      await gateway.handleDisconnect(client);
      gateway.onApplicationShutdown();
    });

    it("clears the expiration timer when the socket disconnects", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 10,
      });
      const { client, disconnectMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(disconnectMock).not.toHaveBeenCalled();
      gateway.onApplicationShutdown();
    });

    it("rejects connections while Redis is not ready", async () => {
      mockRedis.status = "reconnecting";
      const { client, disconnectMock } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);

      expect(disconnectMock).toHaveBeenCalledWith(true);
      expect(verifyAccessTokenMock).not.toHaveBeenCalled();
      expect(dbSelectMock).not.toHaveBeenCalled();
    });

    it("accepts connection with valid JWT in handshake.auth.token", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock, disconnectMock, emitMock } = createMockSocket({
        auth: { token: "valid-jwt" },
      });

      await gateway.handleConnection(client);

      expect(verifyAccessTokenMock).toHaveBeenCalledWith("valid-jwt");
      expect(joinMock).toHaveBeenCalledWith(`user:${mockUserId}`);
      expect(client.data.userId).toBe(mockUserId);
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith("ready", { userId: mockUserId });
    });

    it("emits ready event only after joining the user room and active conversations", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock, emitMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      const callOrder: string[] = [];
      joinMock.mockImplementation(async (room: string | string[]) => {
        callOrder.push(`join:${Array.isArray(room) ? room.join(",") : room}`);
      });
      emitMock.mockImplementation((event: string) => {
        callOrder.push(`emit:${event}`);
      });

      await gateway.handleConnection(client);

      expect(callOrder).toEqual([
        `join:user:${mockUserId}`,
        `join:conv:${mockConvId},conv:${mockConvId2}`,
        "emit:ready",
      ]);
      expect(emitMock).toHaveBeenCalledWith("ready", { userId: mockUserId });
      await gateway.handleDisconnect(client);
      gateway.onApplicationShutdown();
    });

    it("does not emit ready event before user room join resolves", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock, emitMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      let finishJoin!: () => void;
      joinMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishJoin = resolve;
        }),
      );

      const connection = gateway.handleConnection(client);
      await vi.waitFor(() => {
        expect(joinMock).toHaveBeenCalledWith(`user:${mockUserId}`);
      });
      expect(emitMock).not.toHaveBeenCalledWith("ready", expect.anything());

      finishJoin();
      await connection;
      expect(emitMock).toHaveBeenCalledWith("ready", { userId: mockUserId });
      await gateway.handleDisconnect(client);
      gateway.onApplicationShutdown();
    });

    it("does not emit ready event if client disconnects before initialization completes", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock, emitMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      joinMock.mockImplementationOnce(async () => {
        Object.defineProperty(client, "disconnected", { value: true, configurable: true });
      });

      await gateway.handleConnection(client);
      expect(emitMock).not.toHaveBeenCalledWith("ready", expect.anything());
      gateway.onApplicationShutdown();
    });

    it("joins all active conversation rooms on connect", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);

      expect(joinMock).toHaveBeenCalledWith(`user:${mockUserId}`);
      expect(joinMock).toHaveBeenCalledWith([`conv:${mockConvId}`, `conv:${mockConvId2}`]);
    });

    it("fetches active conversation ids without waiting for the user room join", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client, joinMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      let releaseJoin!: () => void;
      joinMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseJoin = resolve;
        }),
      );

      const connection = gateway.handleConnection(client);
      await vi.waitFor(() => {
        expect(activeConversationIdsMock).toHaveBeenCalledWith(mockUserId);
      });
      releaseJoin();
      await connection;
      await gateway.handleDisconnect(client);
      gateway.onApplicationShutdown();
    });

    it("accepts connection with valid JWT in Authorization header", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({
        headers: { authorization: "Bearer header-jwt" },
      });

      await gateway.handleConnection(client);

      expect(verifyAccessTokenMock).toHaveBeenCalledWith("header-jwt");
      expect(client.data.userId).toBe(mockUserId);
    });

    it("accepts connection with valid JWT in Cookie", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({
        headers: { cookie: "other=123; lemon_access_token=cookie-jwt; theme=dark" },
      });

      await gateway.handleConnection(client);

      expect(verifyAccessTokenMock).toHaveBeenCalledWith("cookie-jwt");
      expect(client.data.userId).toBe(mockUserId);
    });

    it("rejects connection immediately when token is missing", async () => {
      const { client, disconnectMock, emitMock } = createMockSocket({});

      await gateway.handleConnection(client);

      expect(disconnectMock).toHaveBeenCalledWith(true);
      expect(emitMock).toHaveBeenCalledWith(
        "error",
        expect.objectContaining({ code: "UNAUTHORIZED" }),
      );
      expect(emitMock).not.toHaveBeenCalledWith("ready", expect.anything());
    });

    it("rejects connection immediately when JWT verification fails", async () => {
      verifyAccessTokenMock.mockRejectedValue(new Error("Token expired"));
      const { client, disconnectMock, emitMock } = createMockSocket({
        auth: { token: "expired-jwt" },
      });

      await gateway.handleConnection(client);

      expect(disconnectMock).toHaveBeenCalledWith(true);
      expect(emitMock).toHaveBeenCalledWith(
        "error",
        expect.objectContaining({ code: "UNAUTHORIZED" }),
      );
      expect(emitMock).not.toHaveBeenCalledWith("ready", expect.anything());
    });
  });

  describe("group call socket boundary", () => {
    function installGroupHandler() {
      const handler = {
        handleMediaState: vi.fn().mockResolvedValue(snapshot),
        handleSocketConnected: vi.fn().mockResolvedValue(undefined),
        handleSocketDisconnected: vi.fn().mockResolvedValue(undefined),
      };
      moduleGetMock.mockImplementation((token: unknown) =>
        token === GROUP_CALL_SOCKET_HANDLER ? handler : undefined,
      );
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      return handler;
    }

    it("dispatches media-state to the lazy group provider and returns a private ACK", async () => {
      const handler = installGroupHandler();
      const { client, emitMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      await gateway.handleConnection(client);
      const dto = { callId: ids.call, joinAttemptId: ids.attempt, connectionState: "CONNECTED" };
      await expect(gateway.handleCallMediaState(client, dto)).resolves.toEqual({
        ok: true,
        data: { call: snapshot },
      });
      expect(handler.handleMediaState).toHaveBeenCalledWith(
        { userId: mockUserId, socketId: client.id },
        dto,
      );
      expect(moduleGetMock).toHaveBeenCalledWith(GROUP_CALL_SOCKET_HANDLER, { strict: false });
      expect(emitMock).not.toHaveBeenCalledWith("call:media-state", expect.anything());
      gateway.onApplicationShutdown();
    });

    it("delivers both success and validation errors through the actual Socket.IO adapter ACK", async () => {
      installGroupHandler();
      const emitter = Object.assign(new EventEmitter(), {
        id: "adapter-socket",
        data: { userId: mockUserId },
        disconnected: false,
        handshake: { address: "127.0.0.1", headers: {} },
      });
      const client = emitter as unknown as Socket;
      const adapter = new IoAdapter();
      adapter.bindMessageHandlers(
        client,
        [
          {
            message: SUBSCRIBE_EVENTS.CALL_MEDIA_STATE,
            methodName: "handleCallMediaState",
            isAckHandledManually: false,
            callback: (data: unknown) => gateway.handleCallMediaState(client, data),
          },
        ],
        (value: Promise<CallMediaStateAck>) => from(value),
      );
      try {
        const success = new Promise<CallMediaStateAck>((resolve) => {
          emitter.emit(
            SUBSCRIBE_EVENTS.CALL_MEDIA_STATE,
            { callId: ids.call, joinAttemptId: ids.attempt, connectionState: "CONNECTED" },
            resolve,
          );
        });
        expect(await success).toEqual({ ok: true, data: { call: snapshot } });
        const invalid = new Promise<CallMediaStateAck>((resolve) => {
          emitter.emit(SUBSCRIBE_EVENTS.CALL_MEDIA_STATE, { callId: "bad" }, resolve);
        });
        expect(await invalid).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      } finally {
        emitter.emit("disconnect");
      }
      expect(emitter.listenerCount(SUBSCRIBE_EVENTS.CALL_MEDIA_STATE)).toBe(0);
    });

    it("waits for authentication before accepting media-state sent before ready", async () => {
      const handler = installGroupHandler();
      let releaseState: (value: {
        isActive: boolean;
        authVersion: number;
        sessionActive: boolean;
      }) => void = () => {};
      findAuthStateMock.mockReturnValue(
        new Promise((resolve) => {
          releaseState = resolve;
        }),
      );
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });
      const connecting = gateway.handleConnection(client);
      const result = gateway.handleCallMediaState(client, {
        callId: ids.call,
        joinAttemptId: ids.attempt,
        connectionState: "CONNECTED",
      });
      await Promise.resolve();
      expect(handler.handleMediaState).not.toHaveBeenCalled();
      releaseState({ isActive: true, authVersion: 0, sessionActive: true });
      await connecting;
      expect(await result).toMatchObject({ ok: true });
      gateway.onApplicationShutdown();
    });

    it("notifies group lifecycle on every socket drop while preserving direct last-socket behavior", async () => {
      const handler = installGroupHandler();
      const direct = {
        handleUserReconnect: vi.fn().mockResolvedValue(undefined),
        handleUserDisconnect: vi.fn().mockResolvedValue(undefined),
      };
      moduleGetMock.mockImplementation((token: unknown) =>
        token === GROUP_CALL_SOCKET_HANDLER ? handler : direct,
      );
      const first = createMockSocket({ auth: { token: "valid-jwt" } }).client;
      const second = createMockSocket({ auth: { token: "valid-jwt" } }).client;
      Object.defineProperty(second, "id", { value: "other-chat-tab" });
      await gateway.handleConnection(first);
      await gateway.handleConnection(second);
      await gateway.handleDisconnect(first);
      expect(handler.handleSocketDisconnected).toHaveBeenCalledExactlyOnceWith({
        userId: mockUserId,
        socketId: first.id,
      });
      expect(direct.handleUserDisconnect).not.toHaveBeenCalled();
      await gateway.handleDisconnect(second);
      expect(handler.handleSocketDisconnected).toHaveBeenCalledTimes(2);
      expect(direct.handleUserDisconnect).toHaveBeenCalledExactlyOnceWith(mockUserId);
      gateway.onApplicationShutdown();
    });

    it("notifies a ready socket without inventing a media CONNECTED transition", async () => {
      const handler = installGroupHandler();
      const { client, emitMock } = createMockSocket({ auth: { token: "valid-jwt" } });
      await gateway.handleConnection(client);
      expect(handler.handleSocketConnected).toHaveBeenCalledExactlyOnceWith({
        userId: mockUserId,
        socketId: client.id,
      });
      expect(handler.handleMediaState).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith("ready", { userId: mockUserId });
      gateway.onApplicationShutdown();
    });

    it("returns UNAVAILABLE when the lifecycle phase has not been installed yet", async () => {
      const { client } = createMockSocket({});
      client.data = { userId: mockUserId };
      const ack = await gateway.handleCallMediaState(client, {
        callId: ids.call,
        joinAttemptId: ids.attempt,
        connectionState: "CONNECTED",
      });
      expect(ack).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    });
  });

  describe("presence", () => {
    it("stores online presence with the live connection count", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);

      expect(pipelineSetMock).toHaveBeenCalledTimes(1);
      const [key, payload, ex, ttl] = pipelineSetMock.mock.calls[0];
      expect(key).toBe(`presence:${mockUserId}`);
      expect(ex).toBe("EX");
      expect(ttl).toBe(90);
      expect(JSON.parse(payload as string)).toEqual({
        state: "online",
        lastSeen: expect.any(Number),
        conns: 1,
      });
      expect(pipelineZaddMock).toHaveBeenCalledWith(
        "presence:online",
        expect.any(Number),
        mockUserId,
      );
    });

    it("hands the last socket drop of a user to the call session handler", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const handleUserDisconnect = vi.fn().mockResolvedValue(undefined);
      const directHandler = {
        handleUserDisconnect,
        handleUserReconnect: vi.fn().mockResolvedValue(undefined),
      };
      moduleGetMock.mockImplementation((token: unknown) =>
        token === CALL_DISCONNECT_HANDLER ? directHandler : undefined,
      );
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);

      // Lazy container lookup: constructor injection cannot see CallModule's
      // global export (the gateway boots before CallModule is initialized).
      expect(moduleGetMock).toHaveBeenCalledWith(CALL_DISCONNECT_HANDLER, { strict: false });
      expect(handleUserDisconnect).toHaveBeenCalledWith(mockUserId);
    });

    it("presence:ping rewrites the payload when the connection count changed", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client: first } = createMockSocket({ auth: { token: "valid-jwt" } });
      const { client: second } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(first);
      await gateway.handleConnection(second);
      await gateway.handleDisconnect(second);
      await gateway.handlePresencePing(first);

      expect(pipelineSetMock).toHaveBeenCalledTimes(3);
      const lastCall = pipelineSetMock.mock.calls[pipelineSetMock.mock.calls.length - 1];
      expect(JSON.parse(lastCall[1] as string)).toEqual({
        state: "online",
        lastSeen: expect.any(Number),
        conns: 1,
      });
    });

    it("presence:ping refreshes only liveness when state and connection count are unchanged", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handlePresencePing(client);

      // no re-serialization / re-SET of the presence JSON — only EXPIRE + ZADD
      expect(pipelineSetMock).toHaveBeenCalledTimes(1);
      expect(pipelineExpireMock).toHaveBeenCalledWith(`presence:${mockUserId}`, 90);
      expect(pipelineZaddMock).toHaveBeenCalledTimes(2);
      expect(pipelineZaddMock).toHaveBeenLastCalledWith(
        "presence:online",
        expect.any(Number),
        mockUserId,
      );
    });

    it("presence:ping rebuilds the state key when it expired since the last write", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      expect(pipelineSetMock).toHaveBeenCalledTimes(1);

      // EXPIRE on a vanished key returns 0 — the cheap refresh must fall back
      // to a full write that restores the presence JSON.
      redisPipelineMock.mockReturnValue({
        set: pipelineSetMock,
        zadd: pipelineZaddMock,
        zrem: pipelineZremMock,
        expire: pipelineExpireMock,
        exec: vi.fn().mockResolvedValue([
          [null, 0],
          [null, 1],
        ]),
      });
      await gateway.handlePresencePing(client);

      expect(pipelineSetMock).toHaveBeenCalledTimes(2);
    });

    it("skips the redundant offline write when the user is already marked offline", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);

      redisTtlMock.mockResolvedValue(-1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pipelineSetMock).toHaveBeenCalledTimes(2); // online + offline write

      const internal = gateway as unknown as {
        presence: { finalizeOffline(userId: string): Promise<void> };
      };
      await internal.presence.finalizeOffline(mockUserId);

      expect(pipelineSetMock).toHaveBeenCalledTimes(2); // offline state unchanged — skipped
    });

    it("rechecks offline presence after another node's heartbeat expires", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);

      redisTtlMock.mockResolvedValueOnce(60).mockResolvedValueOnce(30);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(redisTtlMock).toHaveBeenCalledWith(`presence:${mockUserId}`);
      expect(redisPipelineMock).toHaveBeenCalledTimes(1);
      expect(pipelineZremMock).not.toHaveBeenCalled();
      expect(dbUpdateMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(31_000);

      expect(redisTtlMock).toHaveBeenCalledTimes(2);
      expect(redisPipelineMock).toHaveBeenCalledTimes(2);
      expect(pipelineZremMock).toHaveBeenCalledWith("presence:online", mockUserId);
      expect(updateLastSeenMock).toHaveBeenCalledWith(mockUserId);
    });

    it("marks offline when no other node heartbeats (ttl <= 30)", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);

      redisTtlMock.mockResolvedValue(-1);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(redisPipelineMock).toHaveBeenCalledTimes(2);
      expect(pipelineZremMock).toHaveBeenCalledWith("presence:online", mockUserId);
      expect(updateLastSeenMock).toHaveBeenCalledWith(mockUserId);
    });

    it("reconnect within the grace period cancels the offline timer and refreshes presence", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client: first } = createMockSocket({ auth: { token: "valid-jwt" } });
      const { client: second } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(first);
      await gateway.handleDisconnect(first);
      await vi.advanceTimersByTimeAsync(30_000);

      await gateway.handleConnection(second);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(redisPipelineMock).toHaveBeenCalledTimes(2);
      expect(pipelineZremMock).not.toHaveBeenCalled();
      const lastCall = pipelineSetMock.mock.calls[pipelineSetMock.mock.calls.length - 1];
      expect(JSON.parse(lastCall[1] as string)).toMatchObject({ state: "online", conns: 1 });
    });

    it("still marks offline after grace when the lastSeen DB write fails", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);

      redisTtlMock.mockResolvedValue(-1);
      updateWhereMock.mockRejectedValue(new Error("db down"));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pipelineZremMock).toHaveBeenCalledWith("presence:online", mockUserId);
    });

    it("degrades safely in memory mode without a redis client", async () => {
      vi.useFakeTimers();
      const memoryGateway = new ChatGateway(
        {
          getActiveConversationIds: vi.fn().mockResolvedValue([]),
          isParticipant: vi.fn().mockResolvedValue(true),
        } as unknown as import("../../../../src/domain/conversation/pg.js").ConversationPgRepository,
        {
          updateLastSeen: vi.fn().mockResolvedValue(undefined),
        } as unknown as import("../../../../src/domain/user/service.js").UserService,
        mockJwt,
        null,
        { findAuthState: findAuthStateMock } as never,
        { track: vi.fn().mockReturnValue(vi.fn()) } as never,
        { get: vi.fn().mockReturnValue(undefined) } as never,
        { checkMixedLimit: vi.fn().mockResolvedValue(true) } as never,
      );
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await memoryGateway.handleConnection(client);
      await memoryGateway.handleDisconnect(client);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(redisPipelineMock).not.toHaveBeenCalled();
    });
  });

  describe("onApplicationShutdown", () => {
    it("cancels grace timers so no offline presence or DB write happens after shutdown", async () => {
      vi.useFakeTimers();
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      await gateway.handleDisconnect(client);
      expect(vi.getTimerCount()).toBe(1);

      gateway.onApplicationShutdown();

      expect(vi.getTimerCount()).toBe(0);
      const internal = gateway as unknown as {
        presence: {
          graceTimers: Map<string, unknown>;
          userConnections: Map<string, number>;
          presenceWrites: Map<string, unknown>;
        };
      };
      expect(internal.presence.graceTimers.size).toBe(0);
      expect(internal.presence.userConnections.size).toBe(0);
      expect(internal.presence.presenceWrites.size).toBe(0);

      redisTtlMock.mockResolvedValue(-1);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(redisTtlMock).not.toHaveBeenCalled();
      expect(pipelineZremMock).not.toHaveBeenCalled();
      expect(dbUpdateMock).not.toHaveBeenCalled();
    });

    it("clears tracked connections for users who are still online", async () => {
      verifyAccessTokenMock.mockImplementation(async () => ({
        sub: mockUserId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      }));
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });

      await gateway.handleConnection(client);
      const internal = gateway as unknown as {
        presence: { userConnections: Map<string, number> };
      };
      expect(internal.presence.userConnections.size).toBe(1);

      gateway.onApplicationShutdown();

      expect(internal.presence.userConnections.size).toBe(0);
    });
  });

  describe("handleJoinConversation", () => {
    it("allows active participant to join conversation room", async () => {
      const { client, joinMock } = createMockSocket({});
      client.data = { userId: mockUserId };

      const res = await gateway.handleJoinConversation(client, { conversationId: mockConvId });

      expect(joinMock).toHaveBeenCalledWith(`conv:${mockConvId}`);
      expect(res).toEqual({ success: true, conversationId: mockConvId });
    });

    it("rejects non-participant with NOT_PARTICIPANT error", async () => {
      isParticipantMock.mockResolvedValueOnce(false);

      const { client, joinMock, emitMock } = createMockSocket({});
      client.data = { userId: "outsider-id" };

      const res = await gateway.handleJoinConversation(client, { conversationId: mockConvId });

      // The pre-join membership check rejects an outsider before it ever joins.
      expect(joinMock).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith(
        "error",
        expect.objectContaining({ code: "NOT_PARTICIPANT" }),
      );
      expect(res).toEqual({ success: false, conversationId: mockConvId });
    });

    it("leaves the room when membership is revoked while join is pending", async () => {
      let finishJoin!: () => void;
      const joinPending = new Promise<void>((resolve) => {
        finishJoin = resolve;
      });
      const { client, joinMock, leaveMock, emitMock } = createMockSocket({});
      client.data = { userId: mockUserId };
      joinMock.mockImplementationOnce(() => joinPending);
      // Pre-join check passes, then the caller is revoked before the post-join
      // re-check runs — the post-check must evict them from the room.
      isParticipantMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const result = gateway.handleJoinConversation(client, { conversationId: mockConvId });
      await vi.waitFor(() => expect(joinMock).toHaveBeenCalledWith(`conv:${mockConvId}`));
      finishJoin();

      await expect(result).resolves.toEqual({ success: false, conversationId: mockConvId });
      expect(leaveMock).toHaveBeenCalledWith(`conv:${mockConvId}`);
      expect(emitMock).toHaveBeenCalledWith("error", { code: "NOT_PARTICIPANT" });
    });

    it("does not join the room when the pre-join membership check fails", async () => {
      isParticipantMock.mockResolvedValueOnce(false);

      const { client, joinMock, leaveMock, emitMock } = createMockSocket({});
      client.data = { userId: "outsider-id" };

      const res = await gateway.handleJoinConversation(client, { conversationId: mockConvId });

      expect(joinMock).not.toHaveBeenCalled();
      expect(leaveMock).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith("error", { code: "NOT_PARTICIPANT" });
      expect(res).toEqual({ success: false, conversationId: mockConvId });
    });
  });

  describe("typing:start and typing:stop", () => {
    it.each(["start", "stop"] as const)(
      "broadcasts %s once to the conversation room after the contact-policy check",
      async (event) => {
        const { client, toMock, roomEmitMock } = createMockSocket({});
        client.data = { userId: mockUserId };

        await (event === "start"
          ? gateway.handleTypingStart(client, { conversationId: mockConvId })
          : gateway.handleTypingStop(client, { conversationId: mockConvId }));

        expect(toMock).toHaveBeenCalledExactlyOnceWith(`conv:${mockConvId}`);
        expect(roomEmitMock).toHaveBeenCalledOnce();
        expect(getParticipantUserIdsMock).not.toHaveBeenCalled();
      },
    );

    it.each(["start", "stop"] as const)(
      "does nothing for %s when the socket is not in the conversation room",
      async (event) => {
        const { client, toMock } = createMockSocket({});
        client.data = { userId: mockUserId };
        client.rooms.delete(`conv:${mockConvId}`);

        await (event === "start"
          ? gateway.handleTypingStart(client, { conversationId: mockConvId })
          : gateway.handleTypingStop(client, { conversationId: mockConvId }));

        expect(toMock).not.toHaveBeenCalled();
        expect(redisSetMock).not.toHaveBeenCalled();
        expect(redisDelMock).not.toHaveBeenCalled();
        expect(getParticipantUserIdsMock).not.toHaveBeenCalled();
      },
    );

    it("broadcasts typing:start to the room excluding sender", async () => {
      const { client, toMock, roomEmitMock } = createMockSocket({});
      client.data = { userId: mockUserId };

      await gateway.handleTypingStart(client, { conversationId: mockConvId });

      expect(toMock).toHaveBeenCalledWith(`conv:${mockConvId}`);
      expect(redisSetMock).toHaveBeenCalledWith(
        `typing:${mockConvId}:${mockUserId}`,
        "1",
        "EX",
        TYPING_TTL_SECONDS,
      );
      expect(roomEmitMock).toHaveBeenCalledWith("typing", {
        conversationId: mockConvId,
        userId: mockUserId,
        isTyping: true,
      });
    });

    it("broadcasts typing:stop to the room excluding sender", async () => {
      const { client, toMock, roomEmitMock } = createMockSocket({});
      client.data = { userId: mockUserId };

      await gateway.handleTypingStop(client, { conversationId: mockConvId });

      expect(toMock).toHaveBeenCalledWith(`conv:${mockConvId}`);
      expect(redisDelMock).toHaveBeenCalledWith(`typing:${mockConvId}:${mockUserId}`);
      expect(roomEmitMock).toHaveBeenCalledWith("typing", {
        conversationId: mockConvId,
        userId: mockUserId,
        isTyping: false,
      });
    });

    it.each(["start", "stop"] as const)(
      "emits typing:%s without waiting for the redis write",
      async (event) => {
        let releaseWrite!: () => void;
        const pending = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        redisSetMock.mockReturnValue(pending);
        redisDelMock.mockReturnValue(pending);
        const { client, toMock, roomEmitMock } = createMockSocket({});
        client.data = { userId: mockUserId };

        await (event === "start"
          ? gateway.handleTypingStart(client, { conversationId: mockConvId })
          : gateway.handleTypingStop(client, { conversationId: mockConvId }));

        expect(toMock).toHaveBeenCalledWith(`conv:${mockConvId}`);
        expect(roomEmitMock).toHaveBeenCalledWith(
          "typing",
          expect.objectContaining({ conversationId: mockConvId, userId: mockUserId }),
        );
        releaseWrite();
      },
    );

    it("still broadcasts typing when the redis writes fail", async () => {
      redisSetMock.mockRejectedValue(new Error("redis down"));
      redisDelMock.mockRejectedValue(new Error("redis down"));
      const { client: startClient, toMock: startTo } = createMockSocket({});
      startClient.data = { userId: mockUserId };
      const { client: stopClient, toMock: stopTo } = createMockSocket({});
      stopClient.data = { userId: mockUserId };

      await gateway.handleTypingStart(startClient, { conversationId: mockConvId });
      await gateway.handleTypingStop(stopClient, { conversationId: mockConvId });

      expect(startTo).toHaveBeenCalledWith(`conv:${mockConvId}`);
      expect(stopTo).toHaveBeenCalledWith(`conv:${mockConvId}`);
    });
  });

  describe("redis failure handling", () => {
    it("keeps sockets connected when redis recovers within the disconnect grace period", async () => {
      vi.useFakeTimers();
      const disconnectSocketsMock = vi.fn();
      gateway.server = { disconnectSockets: disconnectSocketsMock } as unknown as Server;

      redisHandler("error")();
      redisHandler("reconnecting")();
      redisHandler("ready")(); // recovered before the grace period elapsed

      await vi.advanceTimersByTimeAsync(REDIS_DISCONNECT_GRACE_MS * 2);

      expect(disconnectSocketsMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels a scheduled disconnect when redis recovers after a partial outage", async () => {
      vi.useFakeTimers();
      const disconnectSocketsMock = vi.fn();
      gateway.server = { disconnectSockets: disconnectSocketsMock } as unknown as Server;

      redisHandler("close")();
      await vi.advanceTimersByTimeAsync(REDIS_DISCONNECT_GRACE_MS / 2);
      redisHandler("connect")();

      await vi.advanceTimersByTimeAsync(REDIS_DISCONNECT_GRACE_MS * 2);

      expect(disconnectSocketsMock).not.toHaveBeenCalled();
    });

    it("disconnects every socket when the redis outage outlasts the grace period", async () => {
      vi.useFakeTimers();
      const disconnectSocketsMock = vi.fn();
      gateway.server = { disconnectSockets: disconnectSocketsMock } as unknown as Server;

      redisHandler("close")();
      redisHandler("error")(); // repeat failures must not stack timers
      redisHandler("reconnecting")();

      await vi.advanceTimersByTimeAsync(REDIS_DISCONNECT_GRACE_MS - 1);
      expect(disconnectSocketsMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(disconnectSocketsMock).toHaveBeenCalledTimes(1);
      expect(disconnectSocketsMock).toHaveBeenCalledWith(true);
    });
  });

  describe("timer ref hygiene", () => {
    it("unrefs presence timers so pending grace work cannot delay process exit", async () => {
      vi.useFakeTimers();
      const tracker = trackUnrefCalls();
      try {
        verifyAccessTokenMock.mockImplementation(async () => ({
          sub: mockUserId,
          authVersion: 0,
          exp: Math.floor(Date.now() / 1000) + 900,
        }));
        const { client } = createMockSocket({ auth: { token: "valid-jwt" } });
        await gateway.handleConnection(client);
        await gateway.handleDisconnect(client);
        redisTtlMock.mockResolvedValue(60); // another node heartbeats → offline recheck scheduled
        await vi.advanceTimersByTimeAsync(60_000);

        // expiry timer + presence grace timer + offline recheck timer
        expect(tracker.timers).toHaveLength(3);
        expect(tracker.timers.every((timer) => timer.unref.mock.calls.length > 0)).toBe(true);
      } finally {
        tracker.restore();
      }
    });

    it("unrefs the redis outage timer so it cannot delay process exit", async () => {
      vi.useFakeTimers();
      const tracker = trackUnrefCalls();
      try {
        gateway.server = { disconnectSockets: vi.fn() } as unknown as Server;
        redisHandler("error")();

        expect(tracker.timers).toHaveLength(1);
        expect(tracker.timers.every((timer) => timer.unref.mock.calls.length > 0)).toBe(true);
      } finally {
        tracker.restore();
      }
    });
  });
  it.each(["reconnect", "disconnect"])(
    "observes a rejected %s call callback without rejecting the socket lifecycle",
    async (action) => {
      verifyAccessTokenMock.mockResolvedValue({
        sub: mockUserId,
        sid: mockConvId,
        authVersion: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
      });
      const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => {});
      const failure = new Error("call callback failed");
      moduleGetMock.mockReturnValue({
        handleUserReconnect:
          action === "reconnect"
            ? vi.fn().mockRejectedValue(failure)
            : vi.fn().mockResolvedValue(undefined),
        handleUserDisconnect:
          action === "disconnect"
            ? vi.fn().mockRejectedValue(failure)
            : vi.fn().mockResolvedValue(undefined),
      });
      const { client } = createMockSocket({ auth: { token: "valid-jwt" } });
      try {
        await gateway.handleConnection(client);
        if (action === "disconnect") await gateway.handleDisconnect(client);
        await Promise.resolve();
        expect(debug).toHaveBeenCalledWith(`Call ${action} callback failed`, {
          userId: mockUserId,
          err: failure,
        });
      } finally {
        gateway.onApplicationShutdown();
        debug.mockRestore();
      }
    },
  );
});
