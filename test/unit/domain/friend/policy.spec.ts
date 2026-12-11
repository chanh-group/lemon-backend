import { describe, expect, it } from "vitest";
import {
  assertContact,
  relationshipSnapshot,
  type RelationshipFacts,
} from "../../../../src/domain/friend/policy.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";

const facts: RelationshipFacts = { userId: "peer", available: true, blockedByPeer: false };
describe("contact policy", () => {
  it.each([
    [{}, "NONE"],
    [{ friendship: { requesterId: "me", status: "PENDING" } }, "OUTGOING_REQUEST"],
    [{ friendship: { requesterId: "peer", status: "PENDING" } }, "INCOMING_REQUEST"],
    [{ friendship: { requesterId: "peer", status: "ACCEPTED" } }, "FRIENDS"],
    [{ blockedByPeer: true }, "UNAVAILABLE"],
    [{ available: false }, "UNAVAILABLE"],
    [{ friendship: { requesterId: "peer", status: "BLOCKED" } }, "UNAVAILABLE"],
    [{ ownBlockId: "mine", blockedByPeer: true }, "BLOCKED_BY_ME"],
    [{ ownBlockId: "mine", available: false }, "BLOCKED_BY_ME"],
  ] as Array<[Partial<RelationshipFacts>, string]>)(
    "maps viewer facts %j to %s",
    (overrides, expected) => {
      const snapshot = relationshipSnapshot("me", { ...facts, ...overrides });
      expect(snapshot.state).toBe(expected);
      expect(snapshot.permissions.sendMessage).toBe(expected === "FRIENDS");
      for (const permission of [
        "reactMessage",
        "editMessage",
        "startCall",
        "acceptCall",
        "issueCallToken",
        "emitTyping",
        "sendReadReceipt",
      ] as const)
        expect(snapshot.permissions[permission]).toBe(expected === "FRIENDS");
      expect(snapshot).not.toHaveProperty("blockedByPeer");
    },
  );

  it("allows only the owner's unblock, including unavailable targets", () => {
    const blocked = relationshipSnapshot("me", { ...facts, available: false, ownBlockId: "mine" });
    expect(blocked.ownBlockId).toBe("mine");
    expect(blocked.permissions.unblock).toBe(true);
    expect(blocked.permissions.block).toBe(false);
    expect(blocked.permissions.sendFriendRequest).toBe(false);
    const reverse = relationshipSnapshot("me", { ...facts, blockedByPeer: true });
    expect(reverse.permissions.block).toBe(true);
    expect(reverse.permissions.unblock).toBe(false);
    expect(reverse.ownBlockId).toBeUndefined();
  });

  it("enforces the same decision for commands and capabilities without leaking a reverse block", () => {
    for (const fields of [{ blockedByPeer: true }, { ownBlockId: "mine" }, { available: false }]) {
      expect(() => assertContact(relationshipSnapshot("me", { ...facts, ...fields }))).toThrow(
        new BusinessError("CONTACT_UNAVAILABLE"),
      );
    }
    expect(() => assertContact(relationshipSnapshot("me", facts))).toThrow(
      new BusinessError("FRIENDSHIP_REQUIRED"),
    );
    expect(() =>
      assertContact(
        relationshipSnapshot("me", {
          ...facts,
          friendship: { requesterId: "peer", status: "ACCEPTED" },
        }),
      ),
    ).not.toThrow();
  });
});
