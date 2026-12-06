import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  editMessageSchema,
  messageAttachmentInputSchema,
  reactMessageSchema,
  sendMessageSchema,
} from "../../../../src/domain/message/dto/request.js";

function messagesFor(schema: z.ZodType, input: unknown, path?: string): string[] {
  const result = schema.safeParse(input);
  if (result.success) {
    return [];
  }
  return result.error.issues
    .filter((issue) => (path === undefined ? true : issue.path.join(".") === path))
    .map((issue) => issue.message);
}

const validClientMsgId = "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b";

describe("Message DTOs", () => {
  describe("messageAttachmentInputSchema", () => {
    const attachment = {
      objectKey: "a",
      fileName: "file.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 1,
    };

    it("accepts S3 object keys up to 1024 UTF-8 bytes and rejects larger keys", () => {
      expect(
        messageAttachmentInputSchema.safeParse({ ...attachment, objectKey: "a".repeat(1024) })
          .success,
      ).toBe(true);
      expect(
        messageAttachmentInputSchema.safeParse({ ...attachment, objectKey: "a".repeat(1025) })
          .success,
      ).toBe(false);
      expect(
        messageAttachmentInputSchema.safeParse({ ...attachment, objectKey: "😀".repeat(256) })
          .success,
      ).toBe(true);
      expect(
        messageAttachmentInputSchema.safeParse({ ...attachment, objectKey: "😀".repeat(257) })
          .success,
      ).toBe(false);
    });
  });
  describe("sendMessageSchema", () => {
    it("accepts a valid TEXT message", () => {
      const result = sendMessageSchema.safeParse({
        body: "Xin chào bạn!",
        kind: "TEXT",
        clientMsgId: validClientMsgId,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.kind).toBe("TEXT");
        expect(result.data.body).toBe("Xin chào bạn!");
        expect(result.data.clientMsgId).toBe(validClientMsgId);
      }
    });

    it("defaults kind to TEXT when omitted", () => {
      const result = sendMessageSchema.safeParse({
        body: "Tin nhắn mặc định",
        clientMsgId: validClientMsgId,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.kind).toBe("TEXT");
      }
    });

    it("accepts valid clientMsgId and replyToId as UUID", () => {
      const result = sendMessageSchema.safeParse({
        body: "Có reply và clientMsgId",
        clientMsgId: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
        replyToId: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6c",
      });
      expect(result.success).toBe(true);
    });

    it("rejects non-UUID clientMsgId with the VALIDATION_UUID_CLIENT_MSG key", () => {
      expect(
        messagesFor(sendMessageSchema, { body: "Hello", clientMsgId: "not-a-uuid" }, "clientMsgId"),
      ).toEqual(["VALIDATION_UUID_CLIENT_MSG"]);
    });

    it("rejects missing clientMsgId", () => {
      const result = sendMessageSchema.safeParse({
        body: "Tin nhắn thiếu clientMsgId",
        kind: "TEXT",
      });
      expect(result.success).toBe(false);
    });

    it("rejects non-UUID replyToId with the VALIDATION_UUID_REPLY_TO key", () => {
      expect(
        messagesFor(
          sendMessageSchema,
          { body: "Hello", clientMsgId: validClientMsgId, replyToId: "not-a-uuid" },
          "replyToId",
        ),
      ).toEqual(["VALIDATION_UUID_REPLY_TO"]);
    });

    it("rejects TEXT message with empty body with VALIDATION_MESSAGE_BODY_REQUIRED", () => {
      expect(
        messagesFor(
          sendMessageSchema,
          { body: "", kind: "TEXT", clientMsgId: validClientMsgId },
          "body",
        ),
      ).toEqual(["VALIDATION_MESSAGE_BODY_REQUIRED"]);
    });

    it("rejects TEXT message with whitespace-only body with VALIDATION_MESSAGE_BODY_REQUIRED", () => {
      expect(
        messagesFor(
          sendMessageSchema,
          { body: "     ", kind: "TEXT", clientMsgId: validClientMsgId },
          "body",
        ),
      ).toEqual(["VALIDATION_MESSAGE_BODY_REQUIRED"]);
    });

    it("rejects TEXT message with missing body with VALIDATION_MESSAGE_BODY_REQUIRED", () => {
      expect(
        messagesFor(sendMessageSchema, { kind: "TEXT", clientMsgId: validClientMsgId }, "body"),
      ).toEqual(["VALIDATION_MESSAGE_BODY_REQUIRED"]);
    });

    it("rejects body longer than 4000 characters with the encoded VALIDATION_BODY_MAX key", () => {
      expect(
        messagesFor(
          sendMessageSchema,
          { body: "a".repeat(4001), kind: "TEXT", clientMsgId: validClientMsgId },
          "body",
        ),
      ).toEqual(["VALIDATION_BODY_MAX|max=4000"]);
    });

    it("accepts exactly 4000 Unicode code points and rejects 4001", () => {
      expect(
        sendMessageSchema.safeParse({
          body: "😀".repeat(4000),
          kind: "TEXT",
          clientMsgId: validClientMsgId,
        }).success,
      ).toBe(true);
      expect(
        messagesFor(
          sendMessageSchema,
          { body: "😀".repeat(4001), kind: "TEXT", clientMsgId: validClientMsgId },
          "body",
        ),
      ).toEqual(["VALIDATION_BODY_MAX|max=4000"]);
    });

    it("requires attachments for media messages and rejects SYSTEM", () => {
      const result = sendMessageSchema.safeParse({
        kind: "IMAGE",
        clientMsgId: validClientMsgId,
      });
      expect(result.success).toBe(false);
      expect(
        sendMessageSchema.safeParse({
          kind: "SYSTEM",
          body: "spoofed",
          clientMsgId: validClientMsgId,
        }).success,
      ).toBe(false);
    });

    it("strips client-supplied storyId and storyPreview from the parsed payload", () => {
      const result = sendMessageSchema.safeParse({
        body: "Spoofed story quote",
        clientMsgId: validClientMsgId,
        storyId: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
        storyPreview: {
          id: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
          kind: "IMAGE",
          bucket: "lemon-stories",
          objectKey: "stories/attacker/secret.jpg",
          caption: "spoofed",
        },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).not.toHaveProperty("storyId");
        expect(result.data).not.toHaveProperty("storyPreview");
      }
    });

    it("rejects invalid kind enum value", () => {
      const result = sendMessageSchema.safeParse({
        body: "Hello",
        clientMsgId: validClientMsgId,
        kind: "UNKNOWN_KIND" as any,
      });
      expect(result.success).toBe(false);
    });
  });

  describe("editMessageSchema", () => {
    it("accepts valid non-empty body", () => {
      const result = editMessageSchema.safeParse({
        body: "Nội dung cập nhật",
      });
      expect(result.success).toBe(true);
    });

    it("rejects empty body with VALIDATION_MESSAGE_BODY_REQUIRED", () => {
      expect(messagesFor(editMessageSchema, { body: "" }, "body")).toEqual([
        "VALIDATION_MESSAGE_BODY_REQUIRED",
      ]);
    });

    it("rejects body longer than 4000 characters with the encoded VALIDATION_BODY_MAX key", () => {
      expect(messagesFor(editMessageSchema, { body: "x".repeat(4001) }, "body")).toEqual([
        "VALIDATION_BODY_MAX|max=4000",
      ]);
    });

    it("uses the same Unicode code-point limit as send", () => {
      expect(editMessageSchema.safeParse({ body: "😀".repeat(4000) }).success).toBe(true);
      expect(messagesFor(editMessageSchema, { body: "😀".repeat(4001) }, "body")).toEqual([
        "VALIDATION_BODY_MAX|max=4000",
      ]);
    });
  });

  describe("sendMessageSchema - forwarding", () => {
    it("accepts a source message ID without client-supplied content", () => {
      const result = sendMessageSchema.safeParse({
        clientMsgId: validClientMsgId,
        isForwarded: true,
        sourceMessageId: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.isForwarded).toBe(true);
      }
    });

    it("requires a source message ID even when attachment keys are supplied", () => {
      expect(sendMessageSchema.safeParse({ body: "Spoofed", isForwarded: true }).success).toBe(
        false,
      );
      expect(
        sendMessageSchema.safeParse({
          isForwarded: true,
          kind: "IMAGE",
          attachments: [
            { objectKey: "chat/other/key", fileName: "a.png", mimeType: "image/png", sizeBytes: 1 },
          ],
        }).success,
      ).toBe(false);
    });

    it("does not accept a source message ID on a normal message", () => {
      expect(
        sendMessageSchema.safeParse({
          body: "Hello",
          sourceMessageId: "0193a2b1-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
        }).success,
      ).toBe(false);
    });
  });

  describe("reactMessageSchema", () => {
    it("accepts allowed emoji reactions", () => {
      for (const emoji of ["👍", "❤️", "😆", "😮", "😢", "😡"]) {
        const result = reactMessageSchema.safeParse({ emoji });
        expect(result.success).toBe(true);
      }
    });

    it("rejects disallowed emoji", () => {
      const result = reactMessageSchema.safeParse({ emoji: "🚀" });
      expect(result.success).toBe(false);
    });
  });
});
