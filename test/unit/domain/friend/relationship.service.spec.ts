import { describe, expect, it, vi } from "vitest";
import { RelationshipService } from "../../../../src/domain/friend/relationship.service.js";
import { relationshipSnapshot } from "../../../../src/domain/friend/policy.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";

function fixture() {
  const relationship = relationshipSnapshot("actor", {
    userId: "peer",
    available: true,
    blockedByPeer: false,
    ownBlockId: "block",
  });
  const result = {
    relationship,
    directConversationId: "conversation",
    changed: true,
    removedFriendship: true,
    terminatedCalls: [
      {
        id: "old-call",
        conversationId: "conversation",
        callerId: "actor",
        calleeId: "peer",
        durationSecs: 42,
      },
    ],
  };
  const repo = {
    block: vi.fn().mockResolvedValue(result),
    unblock: vi.fn().mockResolvedValue({ changed: true, relationship }),
  };
  const realtime = {
    emitFriendRemoved: vi.fn(),
    emitRelationshipUpdated: vi.fn(),
    emitCallEnded: vi.fn(),
    emitCallHistoryUpdated: vi.fn(),
    emitCallTimelineUpdated: vi.fn(),
    leaveCall: vi.fn(),
    clearDirectTyping: vi.fn(),
  };
  const cleanup = { drain: vi.fn().mockResolvedValue(undefined) };
  const cache = {
    invalidateFeedsBestEffort: vi.fn().mockResolvedValue(undefined),
    deleteManyBestEffort: vi.fn().mockResolvedValue(undefined),
  };
  const service = new RelationshipService(
    repo as never,
    realtime as never,
    cleanup as never,
    cache as never,
  );
  return { service, repo, realtime, cleanup, cache, relationship, result };
}

describe("relationship side effects", () => {
  it("publishes committed neutral terminal state and clears direct typing without touching a group", async () => {
    const f = fixture();
    expect(await f.service.block("actor", "peer")).toBe(f.relationship);
    expect(f.realtime.emitCallEnded).toHaveBeenCalledWith("old-call", "actor", "peer", {
      callId: "old-call",
      reason: "CONTACT_UNAVAILABLE",
      durationSecs: 42,
    });
    expect(f.realtime.clearDirectTyping).toHaveBeenCalledWith("conversation", "actor", "peer");
    expect(f.cache.deleteManyBestEffort).toHaveBeenCalledOnce();
    expect(f.cleanup.drain).toHaveBeenCalledOnce();
    expect(f.realtime.emitCallTimelineUpdated).toHaveBeenCalledWith(
      "conversation",
      "old-call",
      "actor",
      "peer",
    );
    expect(f.realtime.leaveCall).toHaveBeenCalledWith(["actor", "peer"], "old-call");
    expect(f.repo.block.mock.invocationCallOrder[0]).toBeLessThan(
      f.realtime.emitRelationshipUpdated.mock.invocationCallOrder[0]!,
    );
  });
  it("does not publish success or execute cleanup when the transaction fails", async () => {
    const f = fixture(),
      error = new BusinessError("CONTACT_UNAVAILABLE");
    f.repo.block.mockRejectedValue(error);
    await expect(f.service.block("actor", "peer")).rejects.toBe(error);
    expect(f.realtime.emitRelationshipUpdated).not.toHaveBeenCalled();
    expect(f.cleanup.drain).not.toHaveBeenCalled();
  });
  it("makes repeated unblock silent and forwards the reviewed block ID unchanged", async () => {
    const f = fixture();
    await f.service.unblock("actor", "peer", "reviewed");
    expect(f.repo.unblock).toHaveBeenCalledWith("actor", "peer", "reviewed");
    f.repo.unblock.mockResolvedValue({ changed: false, relationship: f.relationship });
    await f.service.unblock("actor", "peer", "reviewed");
    expect(f.realtime.emitRelationshipUpdated).toHaveBeenCalledOnce();
    expect(f.cleanup.drain).not.toHaveBeenCalled();
  });
});
