import { Logger } from "@nestjs/common";
import type { Mock, MockInstance } from "vitest";
import type { Socket } from "socket.io";
import type { RateLimiter } from "../../../../src/middleware/ratelimit.js";
import {
  RATE_LIMIT_CALL_MEDIA_STATE_IP_MAX,
  RATE_LIMIT_CALL_MEDIA_STATE_USER_MAX,
  RATE_LIMIT_WINDOW_SECS,
} from "../../../../src/middleware/ratelimit.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";
import { SystemError } from "../../../../src/utils/errors/system.js";
import { CacheError } from "../../../../src/utils/cache/error.js";
import { GroupCallSocketTransport } from "../../../../src/domain/realtime/call.js";
import { CALL_MEDIA_STATE_RATE_LIMIT_ACTION } from "../../../../src/domain/realtime/constants.js";
import type { GroupCallSocketHandler } from "../../../../src/domain/realtime/types.js";
import { ids, snapshot } from "./fixtures.js";

describe("GroupCallSocketTransport", () => {
  const input = { callId: ids.call, joinAttemptId: ids.attempt, connectionState: "CONNECTED" };
  let checkMixedLimit: ReturnType<typeof vi.fn>;
  let handler: { [Method in keyof GroupCallSocketHandler]: Mock<GroupCallSocketHandler[Method]> };
  let resolveHandler: Mock<() => GroupCallSocketHandler | undefined>;
  let isAvailable: Mock<() => boolean>;
  let transport: GroupCallSocketTransport;
  let client: Socket;
  let socketState: { disconnected: boolean };
  let logError: MockInstance<Logger["error"]>;

  beforeEach(() => {
    checkMixedLimit = vi.fn().mockResolvedValue(true);
    handler = {
      handleMediaState: vi.fn().mockResolvedValue(snapshot),
      handleSocketConnected: vi.fn().mockResolvedValue(undefined),
      handleSocketDisconnected: vi.fn().mockResolvedValue(undefined),
    };
    resolveHandler = vi.fn(() => handler);
    isAvailable = vi.fn(() => true);
    transport = new GroupCallSocketTransport({
      resolveHandler,
      isAvailable,
      rateLimiter: { checkMixedLimit } as unknown as RateLimiter,
    });
    socketState = { disconnected: false };
    client = {
      id: "media-socket",
      data: { userId: ids.caller },
      get disconnected() {
        return socketState.disconnected;
      },
      handshake: { address: "127.0.0.1", headers: { "accept-language": "en" } },
    } as unknown as Socket;
    logError = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["CONNECTED", "RECONNECTING", "DISCONNECTED"])(
    "dispatches %s using authenticated user and socket identity",
    async (connectionState) => {
      const dto = { ...input, connectionState };
      await expect(transport.handleMediaState(client, dto)).resolves.toEqual({
        ok: true,
        data: { call: snapshot },
      });
      expect(handler.handleMediaState).toHaveBeenCalledExactlyOnceWith(
        { userId: ids.caller, socketId: "media-socket" },
        dto,
      );
      expect(checkMixedLimit).toHaveBeenCalledWith(
        CALL_MEDIA_STATE_RATE_LIMIT_ACTION,
        ids.caller,
        "127.0.0.1",
        RATE_LIMIT_CALL_MEDIA_STATE_USER_MAX,
        RATE_LIMIT_CALL_MEDIA_STATE_IP_MAX,
        RATE_LIMIT_WINDOW_SECS,
      );
    },
  );

  it("waits for authentication to finish before processing an early message", async () => {
    let ready: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      ready = resolve;
    });
    client.data = {};
    const result = transport.handleMediaState(client, input, pending);
    await Promise.resolve();
    expect(checkMixedLimit).not.toHaveBeenCalled();
    client.data = { userId: ids.caller };
    ready();
    expect(await result).toMatchObject({ ok: true });
  });

  it.each([
    undefined,
    null,
    {},
    { ...input, callId: "bad" },
    { ...input, joinAttemptId: "bad" },
    { ...input, connectionState: "JOINED" },
    { ...input, userId: ids.member },
    { ...input, isHost: true },
  ])("acknowledges invalid or spoofed input %# without dispatch", async (dto) => {
    await expect(transport.handleMediaState(client, dto)).resolves.toEqual({
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "Invalid data" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
    expect(checkMixedLimit).not.toHaveBeenCalled();
  });

  it("rejects messages from a socket without authenticated identity", async () => {
    client.data = {};
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("rejects a socket that disconnects while awaiting its rate limit", async () => {
    checkMixedLimit.mockImplementation(async () => {
      socketState.disconnected = true;
      return true;
    });
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("returns a rate-limit error instead of dropping the ACK", async () => {
    checkMixedLimit.mockResolvedValue(false);
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "TOO_MANY_REQUESTS" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it.each([
    new BusinessError("NOT_PARTICIPANT"),
    new BusinessError("CALL_INVALID_STATE"),
    new BusinessError("CALL_UNAUTHORIZED_PARTICIPANT"),
    new BusinessError("CONFLICT"),
  ])(
    "preserves business error $code from membership, attempt and controlling-socket checks",
    async (error) => {
      vi.mocked(handler.handleMediaState).mockRejectedValue(error);
      expect(await transport.handleMediaState(client, input)).toMatchObject({
        ok: false,
        error: { code: error.code },
      });
    },
  );

  it.each([
    new CacheError("GET", new Error("connection down")),
    new SystemError("database", "database down"),
    new Error("unexpected"),
  ])("returns UNAVAILABLE for lifecycle infrastructure errors %#", async (error) => {
    vi.mocked(handler.handleMediaState).mockRejectedValue(error);
    const ack = await transport.handleMediaState(client, input);
    expect(ack).toEqual({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Service temporarily unavailable, please try again later",
      },
    });
    expect(logError).toHaveBeenCalledWith("Group call media state failed", {
      err: error,
    });
  });

  it("fails closed when the rate limiter is unavailable", async () => {
    checkMixedLimit.mockRejectedValue(new CacheError("rate limit"));
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("fails closed while Redis is unavailable", async () => {
    isAvailable.mockReturnValue(false);
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(checkMixedLimit).not.toHaveBeenCalled();
  });

  it("does not acknowledge success before the lifecycle provider is installed", async () => {
    resolveHandler.mockReturnValue(undefined);
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
  });

  it("strips credentials recursively from a successful private ACK", async () => {
    vi.mocked(handler.handleMediaState).mockResolvedValue({
      ...snapshot,
      token: "secret",
      livekit: { token: "secret" },
      caller: { ...snapshot.caller, token: "secret" },
      roster: snapshot.roster.map((member) => ({ ...member, token: "secret" })),
    } as typeof snapshot);
    const ack = await transport.handleMediaState(client, input);
    expect(ack).toEqual({ ok: true, data: { call: snapshot } });
    expect(JSON.stringify(ack)).not.toContain("secret");
  });

  it("fails closed on an invalid snapshot returned by the lifecycle provider", async () => {
    vi.mocked(handler.handleMediaState).mockResolvedValue({ ...snapshot, joinedCount: -1 });
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(logError).toHaveBeenCalledWith("Group call media state failed", {
      err: expect.any(SystemError),
    });
  });

  it("does not return a private snapshot for a different call", async () => {
    handler.handleMediaState.mockResolvedValue({ ...snapshot, callId: ids.conversation });
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
  });

  it("fails closed when Redis drops while the limiter is running", async () => {
    isAvailable.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("returns an auth error for a socket that already disconnected", async () => {
    socketState.disconnected = true;
    expect(await transport.handleMediaState(client, input)).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
    expect(checkMixedLimit).not.toHaveBeenCalled();
  });

  it("contains rejected authentication initialization in an error ACK", async () => {
    const pending = Promise.reject(new SystemError("database", "auth unavailable"));
    expect(await transport.handleMediaState(client, input, pending)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("notifies lifecycle with the controlling socket context on connect and disconnect", async () => {
    await transport.handleSocketConnected(client);
    await transport.handleSocketDisconnected(client);
    const context = { userId: ids.caller, socketId: "media-socket" };
    expect(handler.handleSocketConnected).toHaveBeenCalledWith(context);
    expect(handler.handleSocketDisconnected).toHaveBeenCalledWith(context);
    expect(handler.handleMediaState).not.toHaveBeenCalled();
  });

  it("does not notify a connect for a disconnected or unauthorized socket", async () => {
    socketState.disconnected = true;
    await transport.handleSocketConnected(client);
    client.data = {};
    await transport.handleSocketDisconnected(client);
    expect(handler.handleSocketConnected).not.toHaveBeenCalled();
    expect(handler.handleSocketDisconnected).not.toHaveBeenCalled();
  });

  it("contains lifecycle notification errors so chat presence can still recover", async () => {
    const error = new SystemError("database", "offline");
    vi.mocked(handler.handleSocketConnected).mockRejectedValue(error);
    await expect(transport.handleSocketConnected(client)).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith("Group call socket lifecycle notification failed", {
      err: error,
      method: "handleSocketConnected",
    });
  });
});
