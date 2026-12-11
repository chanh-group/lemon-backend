import { describe, expect, it } from "vitest";
import { groupReactions, toMessageResponse } from "../../../../src/domain/message/dto/mapper.js";
import type { Message } from "../../../../src/domain/message/schema.js";

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m1",
    conversationId: "c1",
    senderId: "u1",
    kind: "TEXT",
    body: "Hello",
    replyToId: null,
    storyId: null,
    storyPreview: null,
    clientMsgId: "client-1",
    isForwarded: false,
    editedAt: null,
    deletedAt: null,
    createdAt: new Date("2026-10-18T10:00:00Z"),
    ...overrides,
    callId: overrides.callId ?? null,
  };
}

describe("groupReactions", () => {
  const reaction = (emoji: string, userId: string, seconds: number) => ({
    emoji,
    userId,
    createdAt: new Date(Date.UTC(2026, 11, 11, 10, 0, seconds)),
  });

  it("orders distinct emoji by their newest remaining member, independently of count or row order", () => {
    const rows = [
      reaction("👍", "u1", 1),
      reaction("❤️", "u2", 2),
      reaction("😆", "u3", 3),
      reaction("👍", "u4", 4),
    ];
    const expected = [
      { emoji: "👍", count: 2, userIds: ["u1", "u4"] },
      { emoji: "😆", count: 1, userIds: ["u3"] },
      { emoji: "❤️", count: 1, userIds: ["u2"] },
    ];
    expect(groupReactions(rows)).toEqual(expected);
    expect(groupReactions([rows[2]!, rows[1]!, rows[0]!, rows[3]!])).toEqual(expected);
    expect(rows[0]!.emoji).toBe("👍");
  });

  it("ranks a larger but older group below a smaller, more recent group", () => {
    const rows = [reaction("👍", "u1", 1), reaction("👍", "u2", 2), reaction("❤️", "u3", 3)];
    const grouped = groupReactions(rows);
    expect(grouped?.map((r) => r.emoji)).toEqual(["❤️", "👍"]);
    expect(grouped?.[0]).toMatchObject({ emoji: "❤️", count: 1 });
    expect(grouped?.[1]).toMatchObject({ emoji: "👍", count: 2 });
  });

  it("recalculates recency after the newest member removes or changes their emoji", () => {
    const rows = [reaction("👍", "u1", 1), reaction("❤️", "u2", 2), reaction("😆", "u3", 3)];
    expect(groupReactions(rows)?.map((r) => r.emoji)).toEqual(["😆", "❤️", "👍"]);
    expect(groupReactions([...rows, reaction("❤️", "u4", 4)])?.map((r) => r.emoji)).toEqual([
      "❤️",
      "😆",
      "👍",
    ]);
    expect(groupReactions(rows.filter((r) => r.emoji !== "😆"))?.map((r) => r.emoji)).toEqual([
      "❤️",
      "👍",
    ]);
  });

  it("uses a stable tie break and omits internal timestamps from the response", () => {
    const rows = [reaction("👍", "u1", 1), reaction("❤️", "u2", 1)];
    expect(groupReactions(rows)).toEqual(groupReactions([...rows].reverse()));
    const emojis = groupReactions(rows)?.map((r) => r.emoji);
    expect(emojis).toEqual([...emojis!].sort());
    expect(groupReactions(rows)?.[0]).not.toHaveProperty("createdAt");
    expect(groupReactions(rows)?.[0]).not.toHaveProperty("latest");
  });

  it("omits empty reaction summaries", () => {
    expect(groupReactions()).toBeUndefined();
    expect(groupReactions([])).toBeUndefined();
  });
});

describe("toMessageResponse", () => {
  it("returns only call display metadata and no connection credentials", () => {
    const call = {
      id: "call-1",
      callerId: "u1",
      calleeId: "u2",
      media: "VIDEO" as const,
      status: "COMPLETED" as const,
      startedAt: new Date("2026-10-18T10:00:00Z"),
      answeredAt: new Date("2026-10-18T10:00:05Z"),
      endedAt: new Date("2026-10-18T10:01:00Z"),
      endReason: "NORMAL",
      durationSecs: 55,
      accessToken: "sensitive-token-must-not-be-serialized",
    };
    const dto = toMessageResponse({
      ...makeMessage({ kind: "CALL", body: null, callId: call.id }),
      call,
    });
    expect(dto.callId).toBe(call.id);
    expect(dto.call).toMatchObject({ id: call.id, media: "VIDEO", durationSecs: 55 });
    expect(JSON.stringify(dto)).not.toContain("sensitive-token-must-not-be-serialized");
  });
  it("maps visible fields and hides clientMsgId", () => {
    const dto = toMessageResponse(makeMessage());

    expect(dto).toEqual({
      id: "m1",
      conversationId: "c1",
      senderId: "u1",
      kind: "TEXT",
      body: "Hello",
      replyToId: null,
      storyId: null,
      storyPreview: null,
      createdAt: new Date("2026-10-18T10:00:00Z"),
      editedAt: null,
      deletedAt: null,
    });
    expect(dto).not.toHaveProperty("clientMsgId");
  });

  it("nulls body when the message was revoked", () => {
    const deletedAt = new Date("2026-10-18T11:00:00Z");
    const dto = toMessageResponse(
      makeMessage({
        deletedAt,
        storyPreview: {
          id: "story-1",
          kind: "TEXT",
          bucket: null,
          objectKey: null,
          caption: "Private",
          background: null,
        },
      }),
      [
        {
          id: "attachment-1",
          objectKey: "chat/file",
          kind: "FILE",
          fileName: "file.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1,
          width: null,
          height: null,
          durationMs: null,
          previewUrl: "signed-preview-url",
          downloadUrl: "signed-download-url",
        },
      ],
    );

    expect(dto.body).toBeNull();
    expect(dto.deletedAt).toBe(deletedAt);
    expect(dto.storyPreview).toBeNull();
    expect(dto).not.toHaveProperty("attachments");
  });

  it("exposes correlation only to the sender", () => {
    expect(toMessageResponse(makeMessage(), undefined, "u1").clientMsgId).toBe("client-1");
    expect(toMessageResponse(makeMessage(), undefined, "u2")).not.toHaveProperty("clientMsgId");
  });

  it("keeps null body for attachment-only messages that are not revoked", () => {
    const dto = toMessageResponse(makeMessage({ kind: "IMAGE", body: null }));

    expect(dto.body).toBeNull();
    expect(dto.deletedAt).toBeNull();
  });
});
