import { describe, expect, it, vi } from "vitest";
import { DirectCallCleanupService } from "../../../../src/domain/call/direct-cleanup.js";
import { activeCallUserKey } from "../../../../src/utils/cache/keys.js";

describe("durable direct cleanup worker", () => {
  it("uses the old call owner when releasing locks and retains failed room cleanup for retry", async () => {
    const repo = {
      claim: vi.fn().mockResolvedValue([
        { id: "room", callKind: "DIRECT", callId: "old", operation: "DELETE_ROOM" },
        {
          id: "lock",
          callKind: "DIRECT",
          callId: "old",
          operation: "RELEASE_LOCK",
          userId: "actor",
        },
      ]),
      settle: vi.fn().mockResolvedValue(undefined),
    };
    const media = { deleteRoom: vi.fn().mockRejectedValue(new Error("media unavailable")) };
    const cache = { releaseLock: vi.fn().mockResolvedValue(undefined) };
    const worker = new DirectCallCleanupService(repo as never, media as never, cache as never);
    await worker.drain();
    expect(cache.releaseLock).toHaveBeenCalledExactlyOnceWith(activeCallUserKey("actor"), "old");
    expect(repo.settle).toHaveBeenCalledWith(expect.any(String), ["lock"], ["room"]);
  });

  it("does not execute group jobs or overlap polling batches", async () => {
    let release!: (value: unknown[]) => void;
    const repo = {
      claim: vi.fn(
        () =>
          new Promise<unknown[]>((resolve) => {
            release = resolve;
          }),
      ),
      settle: vi.fn(),
    };
    const media = { deleteRoom: vi.fn() },
      cache = { releaseLock: vi.fn() };
    const worker = new DirectCallCleanupService(repo as never, media as never, cache as never);
    const first = worker.onApplicationBootstrap();
    await worker.drain();
    expect(repo.claim).toHaveBeenCalledOnce();
    release([{ id: "group", callKind: "GROUP", callId: "group", operation: "DELETE_ROOM" }]);
    await first;
    expect(media.deleteRoom).not.toHaveBeenCalled();
    expect(repo.settle).toHaveBeenCalledWith(expect.any(String), [], ["group"]);
  });
});
