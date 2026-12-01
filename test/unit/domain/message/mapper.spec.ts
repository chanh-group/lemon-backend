import { describe, expect, it } from "vitest";
import { toMessageResponse, toMessageTimeline } from "../../../../src/domain/message/dto/mapper.js";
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

describe("toMessageTimeline", () => {
  it("maps items and preserves pagination fields", () => {
    const dto = toMessageTimeline({
      items: [makeMessage(), makeMessage({ id: "m2" })],
      nextCursor: "cursor-1",
      hasMore: true,
    });

    expect(dto.items.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(dto.items[0]).not.toHaveProperty("clientMsgId");
    expect(dto.nextCursor).toBe("cursor-1");
    expect(dto.hasMore).toBe(true);
  });

  it("omits nextCursor when there is no more data", () => {
    const dto = toMessageTimeline({ items: [], hasMore: false });

    expect(dto).not.toHaveProperty("nextCursor");
    expect(dto.hasMore).toBe(false);
  });

  it("nulls revoked bodies inside the timeline", () => {
    const dto = toMessageTimeline({
      items: [makeMessage({ deletedAt: new Date("2026-10-18T11:00:00Z") })],
      hasMore: false,
    });

    expect(dto.items[0].body).toBeNull();
  });
});
