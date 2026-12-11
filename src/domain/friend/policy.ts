import { BusinessError } from "../../utils/errors/business.js";

export const RELATIONSHIP_STATE = {
  BLOCKED_BY_ME: "BLOCKED_BY_ME",
  UNAVAILABLE: "UNAVAILABLE",
  FRIENDS: "FRIENDS",
  OUTGOING_REQUEST: "OUTGOING_REQUEST",
  INCOMING_REQUEST: "INCOMING_REQUEST",
  NONE: "NONE",
} as const;
export type RelationshipState = (typeof RELATIONSHIP_STATE)[keyof typeof RELATIONSHIP_STATE];
export interface RelationshipSnapshot {
  userId: string;
  state: RelationshipState;
  ownBlockId?: string;
  permissions: {
    sendMessage: boolean;
    reactMessage: boolean;
    editMessage: boolean;
    emitTyping: boolean;
    sendReadReceipt: boolean;
    startCall: boolean;
    acceptCall: boolean;
    issueCallToken: boolean;
    sendFriendRequest: boolean;
    block: boolean;
    unblock: boolean;
  };
}
export interface RelationshipFacts {
  userId: string;
  available: boolean;
  ownBlockId?: string;
  blockedByPeer: boolean;
  friendship?: { status: "PENDING" | "ACCEPTED" | "BLOCKED"; requesterId: string };
}

/** The same pure policy supplies capabilities and validates transaction-bound writes. */
export function relationshipSnapshot(
  actorId: string,
  facts: RelationshipFacts,
): RelationshipSnapshot {
  const state: RelationshipState = facts.ownBlockId
    ? "BLOCKED_BY_ME"
    : !facts.available || facts.blockedByPeer || facts.friendship?.status === "BLOCKED"
      ? "UNAVAILABLE"
      : facts.friendship?.status === "ACCEPTED"
        ? "FRIENDS"
        : facts.friendship?.status === "PENDING"
          ? facts.friendship.requesterId === actorId
            ? "OUTGOING_REQUEST"
            : "INCOMING_REQUEST"
          : "NONE";
  const contact = state === "FRIENDS" && actorId !== facts.userId;
  return {
    userId: facts.userId,
    state,
    ...(facts.ownBlockId && { ownBlockId: facts.ownBlockId }),
    permissions: {
      sendMessage: contact,
      reactMessage: contact,
      editMessage: contact,
      emitTyping: contact,
      sendReadReceipt: contact,
      startCall: contact,
      acceptCall: contact,
      issueCallToken: contact,
      sendFriendRequest: state === "NONE" && actorId !== facts.userId,
      block: facts.available && !facts.ownBlockId && actorId !== facts.userId,
      unblock: Boolean(facts.ownBlockId),
    },
  };
}

export function assertContact(snapshot: RelationshipSnapshot): void {
  if (snapshot.state === "BLOCKED_BY_ME" || snapshot.state === "UNAVAILABLE")
    throw new BusinessError("CONTACT_UNAVAILABLE");
  if (!snapshot.permissions.sendMessage) throw new BusinessError("FRIENDSHIP_REQUIRED");
}
