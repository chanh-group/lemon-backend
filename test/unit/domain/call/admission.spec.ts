import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessToken } from "livekit-server-sdk";
import { v7 as uuid } from "uuid";
import {
  MediaAdmissionController,
  MediaAdmissionService,
} from "../../../../src/domain/call/admission.js";
const key = "test-admission",
  secret = "test_admission_secret_only_1234567890";
const callId = uuid(),
  identity = uuid();
beforeEach(() => {
  vi.stubEnv("LIVEKIT_API_KEY", key);
  vi.stubEnv("LIVEKIT_API_SECRET", secret);
});
afterEach(() => vi.unstubAllEnvs());
async function token(room = callId, roomJoin = true) {
  const jwt = new AccessToken(key, secret, { identity, ttl: 60 });
  jwt.addGrant({ room, roomJoin });
  return jwt.toJwt();
}
function fixture(direct: boolean) {
  const access = { authorizeToken: vi.fn().mockResolvedValue(undefined) };
  const calls = { findById: vi.fn().mockResolvedValue(direct ? { id: callId } : null) };
  const group = { authorizeMediaIdentity: vi.fn().mockResolvedValue(undefined) };
  return {
    access,
    calls,
    group,
    service: new MediaAdmissionService(access as never, calls as never, group as never),
  };
}
describe("LiveKit admission", () => {
  it("verifies the signature and uses transaction-backed direct authorization on every handshake", async () => {
    const f = fixture(true),
      jwt = await token();
    await f.service.authorize(jwt);
    await f.service.authorize(jwt);
    expect(f.access.authorizeToken).toHaveBeenCalledTimes(2);
    expect(f.access.authorizeToken).toHaveBeenCalledWith(identity, callId, expect.any(Function));
    expect(f.group.authorizeMediaIdentity).not.toHaveBeenCalled();
  });
  it("authorizes group attempts via the existing group lifecycle, never the direct block policy", async () => {
    const f = fixture(false);
    await f.service.authorize(await token());
    expect(f.group.authorizeMediaIdentity).toHaveBeenCalledWith(callId, identity);
    expect(f.access.authorizeToken).not.toHaveBeenCalled();
  });
  it("rejects malformed credentials and non-join grants before database access", async () => {
    const f = fixture(true);
    for (const jwt of ["invalid", await token("not-a-call"), await token(callId, false)])
      await expect(f.service.authorize(jwt)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(f.calls.findById).not.toHaveBeenCalled();
  });
  it("does not convert infrastructure failure to a credential denial", async () => {
    const f = fixture(true),
      error = new Error("database unavailable");
    f.calls.findById.mockRejectedValue(error);
    await expect(f.service.authorize(await token())).rejects.toBe(error);
  });
  it("requires a bearer or query token in the public controller", async () => {
    const f = fixture(true),
      controller = new MediaAdmissionController(f.service);
    await expect(controller.authorize()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await controller.authorize(undefined, `Bearer ${await token()}`);
    expect(f.access.authorizeToken).toHaveBeenCalledOnce();
  });
});
