import { SystemError } from "../../../../src/utils/errors/system.js";
import { LiveKitMediaService } from "../../../../src/domain/call/media.js";
import { LIVEKIT_TOKEN_TTL_SECONDS } from "../../../../src/domain/call/constants.js";

const sdk = vi.hoisted(() => ({
  remove: vi.fn(),
  deleteRoom: vi.fn(),
  jwt: vi.fn(),
  token: vi.fn(),
  grant: vi.fn(),
}));
vi.mock("livekit-server-sdk", () => ({
  AccessToken: vi.fn(function (key: string, secret: string, options: unknown) {
    sdk.token(key, secret, options);
    return { addGrant: sdk.grant, toJwt: sdk.jwt };
  }),
  RoomServiceClient: vi.fn(function () {
    return { removeParticipant: sdk.remove, deleteRoom: sdk.deleteRoom };
  }),
}));

describe("LiveKitMediaService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("LIVEKIT_URL", "http://localhost:7880");
    vi.stubEnv("LIVEKIT_PUBLIC_URL", "wss://media.example.test");
    vi.stubEnv("LIVEKIT_API_KEY", "test-key");
    vi.stubEnv("LIVEKIT_API_SECRET", "test-secret");
    sdk.jwt.mockResolvedValue("private-token");
    sdk.remove.mockResolvedValue(undefined);
    sdk.deleteRoom.mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("issues a short-lived room-scoped token using the attempt identity", async () => {
    expect(await new LiveKitMediaService().token("call", "attempt", "Member")).toEqual({
      serverUrl: "wss://media.example.test",
      room: "call",
      token: "private-token",
    });
    expect(sdk.token).toHaveBeenCalledWith("test-key", "test-secret", {
      identity: "attempt",
      name: "Member",
      ttl: LIVEKIT_TOKEN_TTL_SECONDS,
    });
    expect(sdk.grant).toHaveBeenCalledWith({
      roomJoin: true,
      room: "call",
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
  });
  it("removes the exact attempt and deletes only the requested room", async () => {
    const service = new LiveKitMediaService();
    await service.remove("call", "old-attempt");
    await service.deleteRoom("call");
    expect(sdk.remove).toHaveBeenCalledWith("call", "old-attempt");
    expect(sdk.deleteRoom).toHaveBeenCalledWith("call");
  });
  it("treats an already absent participant or room as idempotent cleanup", async () => {
    sdk.remove.mockRejectedValue({ code: "not_found" });
    sdk.deleteRoom.mockRejectedValue({ status: 404 });
    const service = new LiveKitMediaService();
    await expect(service.remove("call", "attempt")).resolves.toBeUndefined();
    await expect(service.deleteRoom("call")).resolves.toBeUndefined();
  });
  it("preserves SDK failures as infrastructure errors", async () => {
    const cause = new Error("offline");
    sdk.jwt.mockRejectedValue(cause);
    sdk.remove.mockRejectedValue(cause);
    sdk.deleteRoom.mockRejectedValue(cause);
    const service = new LiveKitMediaService();
    await expect(service.token("call", "attempt", "Member")).rejects.toBeInstanceOf(SystemError);
    await expect(service.remove("call", "attempt")).rejects.toMatchObject({
      kind: "unavailable",
      cause,
    });
    await expect(service.deleteRoom("call")).rejects.toMatchObject({ kind: "unavailable", cause });
  });
});
