import { describe, expect, it } from "vitest";
import {
  createStorySchema,
  reactStorySchema,
  replyStorySchema,
} from "../../../../src/domain/story/dto/request.js";
import { STORY_MAX_DURATION_MS } from "../../../../src/domain/story/constants.js";
import { OBJECT_KEY_MAX_BYTES } from "../../../../src/domain/message/constants.js";

describe("createStorySchema", () => {
  it("accepts S3 object keys up to 1024 UTF-8 bytes and rejects larger keys", () => {
    const prefix = "stories/user-1/";
    const padding = "a".repeat(OBJECT_KEY_MAX_BYTES - prefix.length);
    expect(
      createStorySchema.safeParse({ kind: "IMAGE", objectKey: prefix + padding }).success,
    ).toBe(true);
    expect(
      createStorySchema.safeParse({ kind: "IMAGE", objectKey: prefix + padding + "a" }).success,
    ).toBe(false);
    expect(
      createStorySchema.safeParse({ kind: "IMAGE", objectKey: "😀".repeat(256) }).success,
    ).toBe(true);
    expect(
      createStorySchema.safeParse({ kind: "IMAGE", objectKey: "😀".repeat(257) }).success,
    ).toBe(false);
  });
  it("accepts a valid IMAGE payload", () => {
    const result = createStorySchema.safeParse({
      kind: "IMAGE",
      objectKey: "stories/user-1/photo.jpg",
      width: 1080,
      height: 1920,
      caption: "A sunny day",
    });

    expect(result.success).toBe(true);
  });

  it("rejects a caption longer than 500", () => {
    const result = createStorySchema.safeParse({
      kind: "TEXT",
      caption: "a".repeat(501),
    });

    expect(result.success).toBe(false);
  });

  it("rejects negative width", () => {
    const result = createStorySchema.safeParse({
      kind: "IMAGE",
      objectKey: "stories/user-1/photo.jpg",
      width: -1,
    });

    expect(result.success).toBe(false);
  });

  it("strips unknown fields like bucket", () => {
    const result = createStorySchema.safeParse({
      kind: "TEXT",
      caption: "x",
      bucket: "evil",
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected the payload to be accepted");
    }
    expect(result.data).not.toHaveProperty("bucket");
  });

  it("strips client-supplied mimeType (server derives it from HEAD)", () => {
    const result = createStorySchema.safeParse({
      kind: "IMAGE",
      objectKey: "stories/user-1/photo.jpg",
      mimeType: "image/jpeg",
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected the payload to be accepted");
    }
    expect(result.data).not.toHaveProperty("mimeType");
  });

  it("accepts one minute and rejects larger declared durations", () => {
    expect(
      createStorySchema.safeParse({ kind: "VIDEO", durationMs: STORY_MAX_DURATION_MS }).success,
    ).toBe(true);
    expect(
      createStorySchema.safeParse({ kind: "VIDEO", durationMs: STORY_MAX_DURATION_MS + 1 }).success,
    ).toBe(false);
  });

  it("rejects a non-integer durationMs", () => {
    const result = createStorySchema.safeParse({
      kind: "VIDEO",
      objectKey: "stories/user-1/clip.mp4",
      durationMs: 10.5,
    });

    expect(result.success).toBe(false);
  });
});

describe("reactStorySchema", () => {
  it("accepts a valid emoji", () => {
    const result = reactStorySchema.safeParse({ emoji: "❤️" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected success");
    expect(result.data.emoji).toBe("❤️");
  });

  it("rejects an emoji outside the allowlist", () => {
    const result = reactStorySchema.safeParse({ emoji: "🎉" });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected failure");
    expect(result.error.issues[0]?.message).toBe("VALIDATION_ENUM");
  });

  it("rejects an emoji padded with whitespace", () => {
    const result = reactStorySchema.safeParse({ emoji: "  🔥  " });
    expect(result.success).toBe(false);
  });

  it("rejects empty emoji string", () => {
    const result = reactStorySchema.safeParse({ emoji: "   " });
    expect(result.success).toBe(false);
  });
});

describe("replyStorySchema", () => {
  it("accepts valid reply body", () => {
    const result = replyStorySchema.safeParse({ body: "What a view! 🌟" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected success");
    expect(result.data.body).toBe("What a view! 🌟");
  });

  it("rejects empty or whitespace-only reply body", () => {
    const result = replyStorySchema.safeParse({ body: "   " });
    expect(result.success).toBe(false);
  });

  it("rejects body exceeding 4000 characters", () => {
    const result = replyStorySchema.safeParse({ body: "x".repeat(4001) });
    expect(result.success).toBe(false);
  });

  it("uses the message Unicode code-point limit", () => {
    expect(replyStorySchema.safeParse({ body: "😀".repeat(4000) }).success).toBe(true);
    expect(replyStorySchema.safeParse({ body: "😀".repeat(4001) }).success).toBe(false);
  });
});
