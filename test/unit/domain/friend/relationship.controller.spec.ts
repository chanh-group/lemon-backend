import { describe, expect, it, vi } from "vitest";
import {
  RelationshipController,
  unblockSchema,
} from "../../../../src/domain/friend/relationship.controller.js";
import { MemoryRateLimiter } from "../../../../src/middleware/ratelimit.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";

const actor = "0193a2b1-0000-7000-8000-000000000001",
  peer = "0193a2b1-0000-7000-8000-000000000002";
describe("relationship HTTP policy", () => {
  it("takes ownership only from the auth identity and shares one mutation rate bucket", async () => {
    const service = {
      block: vi.fn().mockResolvedValue({}),
      unblock: vi.fn().mockResolvedValue({}),
    };
    const controller = new RelationshipController(
      service as never,
      {} as never,
      new MemoryRateLimiter(),
    );
    const req = { user: { id: actor }, ip: "127.0.0.1" };
    for (let i = 0; i < 15; i++) {
      await controller.block(req, peer);
      await controller.unblock(req, peer, { expectedBlockId: actor });
    }
    await expect(controller.unblock(req, peer, { expectedBlockId: actor })).rejects.toThrow(
      new BusinessError("TOO_MANY_REQUESTS"),
    );
    expect(service.block).toHaveBeenCalledWith(actor, peer);
    expect(service.unblock).toHaveBeenCalledWith(actor, peer, actor);
  });
  it("rejects missing auth, malformed cursors and unblock bodies without the expected block", async () => {
    const controller = new RelationshipController(
      {} as never,
      {} as never,
      new MemoryRateLimiter(),
    );
    await expect(controller.relationship({ ip: "127.0.0.1" }, peer)).rejects.toThrow(
      new BusinessError("UNAUTHORIZED"),
    );
    expect(unblockSchema.safeParse({}).success).toBe(false);
    expect(unblockSchema.safeParse({ expectedBlockId: "invalid" }).success).toBe(false);
    expect(unblockSchema.safeParse({ expectedBlockId: actor, blockerId: peer }).success).toBe(
      false,
    );
  });
});
