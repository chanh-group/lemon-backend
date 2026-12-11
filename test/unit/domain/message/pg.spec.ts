import { lockDirectContact } from "../../../../src/domain/friend/policy.pg.js";
vi.mock("../../../../src/domain/friend/policy.pg.js", () => ({
  lockDirectContact: vi.fn().mockResolvedValue(undefined),
}));
beforeEach(() => {
  vi.mocked(lockDirectContact).mockReset().mockResolvedValue(undefined);
});
import type { SQL } from "drizzle-orm";
import { asc, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DrizzleDb } from "../../../../src/configs/database.js";
import { conversations } from "../../../../src/domain/conversation/schema.js";
import { MessagePgRepository } from "../../../../src/domain/message/pg.js";
import {
  ATTACHMENT_PREVIEW_TOKEN,
  MESSAGE_REVOKED_PREVIEW_TOKEN,
  STORY_REACTION_PREVIEW_TOKEN,
} from "../../../../src/domain/message/constants.js";
import type { ReplyTargetMessage } from "../../../../src/domain/message/repository.js";
import {
  type Message,
  type MessageAttachment,
  type MessageReaction,
  messageAttachments,
  messageHiddenForUsers,
  messageReactions,
  messages,
} from "../../../../src/domain/message/schema.js";
import { MAX_MESSAGE_PAGE_SIZE } from "../../../../src/domain/pagination.constants.js";
import { users } from "../../../../src/domain/user/schema.js";
import { BusinessError } from "../../../../src/utils/errors/business.js";

function makeSelectChain() {
  const limitMock = vi.fn<(limit: number) => Promise<unknown[]>>().mockResolvedValue([]);
  const forMock = vi.fn(() => ({
    limit: limitMock,
    // oxlint-disable-next-line unicorn/no-thenable
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      limitMock(0).then(resolve, reject),
  }));
  const makeOrderByResult = () => ({
    limit: limitMock,
    // oxlint-disable-next-line unicorn/no-thenable
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      limitMock(0).then(resolve, reject),
  });
  const orderByMock = vi.fn(makeOrderByResult);
  const makeWhereResult = (condition: SQL) => ({
    limit: limitMock,
    for: forMock,
    orderBy: orderByMock,
    // Renders like the EXISTS probe the repository builds with notExists().
    getSQL: () => sql`select 1 where ${condition}`,
    // oxlint-disable-next-line unicorn/no-thenable
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      limitMock(0).then(resolve, reject),
  });
  const whereMock = vi.fn(makeWhereResult);
  const innerJoinMock = vi.fn(() => ({ where: whereMock }));
  const leftJoinMock = vi.fn(() => ({ where: whereMock }));
  const fromMock = vi.fn(() => ({
    where: whereMock,
    innerJoin: innerJoinMock,
    leftJoin: leftJoinMock,
  }));
  const selectMock = vi.fn((_fields?: unknown) => ({ from: fromMock }));

  return {
    selectMock,
    fromMock,
    whereMock,
    innerJoinMock,
    leftJoinMock,
    forMock,
    orderByMock,
    limitMock,
  };
}

function makeDb() {
  const txSelect = makeSelectChain();

  const returningMock = vi.fn<(cols?: unknown) => Promise<unknown[]>>().mockResolvedValue([]);
  const dbOnConflictMock = vi.fn().mockResolvedValue([]);
  const onConflictDoNothingMock = vi
    .fn<(config: { target: unknown[]; where: SQL }) => { returning: typeof returningMock }>()
    .mockReturnValue({ returning: returningMock });
  const valuesMock = vi.fn<(values: unknown) => unknown>(() => ({
    returning: returningMock,
    onConflictDoNothing: onConflictDoNothingMock,
    onConflictDoUpdate: dbOnConflictMock,
  }));
  const insertMock = vi.fn<(table: unknown) => unknown>(() => ({ values: valuesMock }));

  const updateReturningMock = vi.fn<(cols?: unknown) => Promise<unknown[]>>().mockResolvedValue([]);
  const updateWhereResult = {
    returning: updateReturningMock,
    // oxlint-disable-next-line unicorn/no-thenable
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve([]).then(resolve, reject),
  };
  const updateWhereMock = vi.fn<(condition: SQL) => typeof updateWhereResult>(
    () => updateWhereResult,
  );
  const setMock = vi.fn<(values: unknown) => unknown>(() => ({ where: updateWhereMock }));
  const updateMock = vi.fn<(table: unknown) => unknown>(() => ({ set: setMock }));

  const dbSelect = makeSelectChain();

  const deleteWhereMock = vi.fn<(condition: SQL) => Promise<unknown>>().mockResolvedValue([]);
  const deleteMock = vi.fn<(table: unknown) => unknown>(() => ({ where: deleteWhereMock }));

  const dbValuesMock = vi.fn(() => ({
    onConflictDoUpdate: dbOnConflictMock,
    returning: returningMock,
  }));
  const dbInsertMock = vi.fn(() => ({ values: dbValuesMock }));

  const txExecuteMock = vi
    .fn<(query: SQL) => Promise<{ rows: unknown[] }>>()
    .mockResolvedValue({ rows: [] });
  const tx = {
    select: txSelect.selectMock,
    insert: insertMock,
    update: updateMock,
    delete: deleteMock,
    execute: txExecuteMock,
  };
  const transactionMock = vi.fn(
    (
      cb: (t: typeof tx) => Promise<unknown>,
      _config?: {
        isolationLevel?: "read uncommitted" | "read committed" | "repeatable read" | "serializable";
      },
    ) => cb(tx),
  );
  const db = {
    select: dbSelect.selectMock,
    transaction: transactionMock,
    delete: deleteMock,
    insert: dbInsertMock,
  } as unknown as DrizzleDb;

  return {
    db,
    txSelect,
    txExecuteMock,
    dbSelect,
    insertMock,
    valuesMock,
    onConflictDoNothingMock,
    returningMock,
    updateMock,
    setMock,
    updateWhereMock,
    updateReturningMock,
    deleteMock,
    deleteWhereMock,
    dbInsertMock,
    dbValuesMock,
    dbOnConflictMock,
    transactionMock,
  };
}

function mockActiveGroupMember(
  txSelect: ReturnType<typeof makeSelectChain>,
  withClientMsgId = true,
) {
  txSelect.limitMock
    .mockResolvedValueOnce([{ kind: "GROUP" }])
    .mockResolvedValueOnce([{ leftAt: null }]);
  if (withClientMsgId) txSelect.limitMock.mockResolvedValueOnce([]);
}

const dialect = new PgDialect();
const render = (condition: SQL) => dialect.sqlToQuery(condition);

const conversationId = "0193a2b1-0000-7000-8000-000000000010";
const senderId = "0193a2b1-0000-7000-8000-000000000001";
const clientMsgId = "0193a2b1-0000-7000-8000-0000000000c1";

const existingRow: Message = {
  id: "0193a2b1-0000-7000-8000-000000000020",
  conversationId,
  senderId,
  kind: "TEXT",
  callId: null,
  body: "Hello from the first attempt",
  replyToId: null,
  storyId: null,
  storyPreview: null,
  clientMsgId,
  isForwarded: false,
  editedAt: null,
  deletedAt: null,
  createdAt: new Date("2026-10-19T00:00:00Z"),
};

const messageId = existingRow.id;
const partnerId = "0193a2b1-0000-7000-8000-000000000002";

const uniqueViolation = { code: "23505", constraint: "messages_client_msg_uq" };
const boundaryId = "0193a2b1-0000-7000-8000-000000000030";
const joinedAt = new Date("2026-01-01T00:00:00Z");

const attachmentRow: MessageAttachment = {
  id: "0193a2b1-0000-7000-8000-000000000040",
  messageId,
  kind: "IMAGE",
  bucket: "lemon-media",
  objectKey: "msg/u1/a.jpg",
  fileName: "a.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1234,
  width: 1200,
  height: 800,
  durationMs: null,
  checksum: "abc123",
  createdAt: new Date("2026-10-19T00:00:01Z"),
};

const reactionRow: MessageReaction = {
  messageId,
  userId: senderId,
  emoji: "❤️",
  createdAt: new Date("2026-10-19T00:00:02Z"),
};

describe("MessagePgRepository.createMessageWithConversationUpdate", () => {
  it("returns the existing row when a concurrent insert hits the unique index", async () => {
    const { db, dbSelect, transactionMock } = makeDb();
    transactionMock.mockRejectedValueOnce(uniqueViolation);
    dbSelect.limitMock.mockResolvedValueOnce([existingRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "Hello from the first attempt",
      clientMsgId,
    });

    expect(result).toEqual({ message: { ...existingRow, attachments: [] }, isNew: false });
    expect(dbSelect.fromMock).toHaveBeenCalledWith(messages);
    expect(dbSelect.limitMock).toHaveBeenCalledWith(1);
    const lookup = render(dbSelect.whereMock.mock.calls[0][0]);
    expect(lookup.sql).toContain('"messages"."conversation_id" =');
    expect(lookup.sql).toContain('"messages"."sender_id" =');
    expect(lookup.sql).toContain('"messages"."client_msg_id" =');
    expect(lookup.params).toEqual([conversationId, senderId, clientMsgId]);
  });

  it("rejects with CONFLICT when the winning insert cannot be read back", async () => {
    const { db, dbSelect, transactionMock } = makeDb();
    transactionMock.mockRejectedValueOnce(uniqueViolation);
    dbSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    const error = await repo
      .createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello from the first attempt",
        clientMsgId,
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BusinessError);
    expect((error as BusinessError).code).toBe("CONFLICT");
    expect(dbSelect.limitMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows a non-unique-violation error unchanged", async () => {
    const { db, transactionMock } = makeDb();
    const infraError = { code: "08006", message: "connection failure" };
    transactionMock.mockRejectedValueOnce(infraError);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello from the first attempt",
        clientMsgId,
      }),
    ).rejects.toBe(infraError);
  });

  it("maps a foreign-key violation to BAD_REQUEST instead of an opaque 500", async () => {
    const { db, transactionMock } = makeDb();
    const fkViolation = { code: "23503", constraint: "messages_story_id_stories_id_fk" };
    transactionMock.mockRejectedValueOnce(fkViolation);
    const repo = new MessagePgRepository(db);

    const error = await repo
      .createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello from the first attempt",
        clientMsgId,
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BusinessError);
    expect((error as BusinessError).code).toBe("BAD_REQUEST");
  });

  it("rethrows a 23505 from a different constraint unchanged", async () => {
    const { db, dbSelect, transactionMock } = makeDb();
    const otherViolation = { code: "23505", constraint: "conversations_direct_key_uq" };
    transactionMock.mockRejectedValueOnce(otherViolation);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello from the first attempt",
        clientMsgId,
      }),
    ).rejects.toBe(otherViolation);
    expect(dbSelect.selectMock).not.toHaveBeenCalled();
  });

  it("inserts the message and refreshes the conversation preview on the happy path", async () => {
    const {
      db,
      txSelect,
      dbSelect,
      returningMock,
      updateMock,
      setMock,
      updateWhereMock,
      onConflictDoNothingMock,
    } = makeDb();
    mockActiveGroupMember(txSelect);
    returningMock.mockResolvedValueOnce([existingRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "Hello from the first attempt",
      clientMsgId,
    });

    expect(result).toEqual({ message: existingRow, isNew: true });
    expect(txSelect.selectMock).toHaveBeenCalledTimes(3);
    expect(onConflictDoNothingMock).toHaveBeenCalledTimes(1);
    const conflictTarget = onConflictDoNothingMock.mock.calls[0][0];
    expect(conflictTarget.target).toHaveLength(3);
    expect(render(conflictTarget.where).sql).toContain('"messages"."client_msg_id" IS NOT NULL');
    expect(dbSelect.selectMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith(conversations);
    const values = setMock.mock.calls[0][0] as { unreadRevision: SQL; lastMessagePreview: SQL };
    expect(render(values.unreadRevision).sql).toContain('"conversations"."unread_revision" + 1');
    expect(render(values.lastMessagePreview).params).toContain("Hello from the first attempt");
    const update = render(updateWhereMock.mock.calls[0][0]);
    expect(update.sql).toContain('"conversations"."id" =');
    expect(update.params).toEqual([conversationId]);
  });

  it("uses the attachment preview when the message has no body", async () => {
    const { db, txSelect, returningMock, setMock } = makeDb();
    mockActiveGroupMember(txSelect);
    const attachmentRow: Message = { ...existingRow, body: null, kind: "IMAGE" };
    returningMock.mockResolvedValueOnce([attachmentRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "IMAGE",
      clientMsgId,
    });

    expect(result).toEqual({ message: attachmentRow, isNew: true });
    const values = setMock.mock.calls[0][0] as { lastMessagePreview: SQL };
    expect(render(values.lastMessagePreview).params).toContain(ATTACHMENT_PREVIEW_TOKEN);
  });

  it("uses the story reaction marker as the conversation preview", async () => {
    const { db, txSelect, returningMock, setMock } = makeDb();
    mockActiveGroupMember(txSelect);
    const reactionRow: Message = { ...existingRow, body: "🔥", kind: "STORY_REACTION" };
    returningMock.mockResolvedValueOnce([reactionRow]);
    const repo = new MessagePgRepository(db);

    await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "🔥",
      kind: "STORY_REACTION",
      clientMsgId,
    });

    const values = setMock.mock.calls[0][0] as { lastMessagePreview: SQL };
    expect(render(values.lastMessagePreview).params).toContain(STORY_REACTION_PREVIEW_TOKEN);
  });

  it("locks the accepted friendship until a direct message transaction commits", async () => {
    const { db, txSelect, returningMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ kind: "DIRECT" }])
      .mockResolvedValueOnce([{ leftAt: null }])
      .mockResolvedValueOnce([{ status: "ACCEPTED" }]);
    returningMock.mockResolvedValueOnce([existingRow]);
    const repo = new MessagePgRepository(db);

    await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "Hello from the first attempt",
      requiredFriendship: { userAId: senderId, userBId: "0193a2b1-0000-7000-8000-000000000002" },
    });

    expect(lockDirectContact).toHaveBeenCalledWith(expect.anything(), conversationId, senderId);
  });

  it("rejects a direct message if the friendship was blocked before the transaction lock", async () => {
    vi.mocked(lockDirectContact).mockRejectedValueOnce(new BusinessError("CONTACT_UNAVAILABLE"));
    const { db, txSelect, insertMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ kind: "DIRECT" }])
      .mockResolvedValueOnce([{ leftAt: null }])
      .mockResolvedValueOnce([{ status: "BLOCKED" }]);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello",
        requiredFriendship: { userAId: senderId, userBId: "0193a2b1-0000-7000-8000-000000000002" },
      }),
    ).rejects.toMatchObject({ code: "CONTACT_UNAVAILABLE" });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("inserts message with storyId and storyPreview", async () => {
    const { db, txSelect, valuesMock, returningMock } = makeDb();
    mockActiveGroupMember(txSelect);
    const storyId = "0193a2b1-0000-7000-8000-000000000099";
    const storyPreview = {
      id: storyId,
      kind: "IMAGE" as const,
      bucket: "lemon-stories",
      objectKey: "stories/u/a.jpg",
      caption: "Sunset",
      background: null,
    };
    const storyReplyRow: Message = {
      ...existingRow,
      storyId,
      storyPreview,
    };
    returningMock.mockResolvedValueOnce([storyReplyRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "Nice photo!",
      storyId,
      storyPreview,
    });

    expect(result).toEqual({ message: storyReplyRow, isNew: true });
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storyId,
        storyPreview,
      }),
    );
  });

  it("returns the existing row when the insert is swallowed by the clientMsgId unique index", async () => {
    const { db, txSelect, returningMock, onConflictDoNothingMock } = makeDb();
    returningMock.mockResolvedValueOnce([]);
    mockActiveGroupMember(txSelect, false);
    txSelect.limitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([existingRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      body: "Hello from the first attempt",
      clientMsgId,
    });

    expect(result).toEqual({ message: { ...existingRow, attachments: [] }, isNew: false });
    expect(onConflictDoNothingMock).toHaveBeenCalledTimes(1);
    const lookup = render(txSelect.whereMock.mock.calls[3][0]);
    expect(lookup.sql).toContain('"messages"."client_msg_id" =');
    expect(lookup.params).toEqual([conversationId, senderId, clientMsgId]);
  });

  it("rejects with CONFLICT when the swallowed insert has no readable row", async () => {
    const { db, txSelect, returningMock } = makeDb();
    returningMock.mockResolvedValueOnce([]);
    mockActiveGroupMember(txSelect, false);
    txSelect.limitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    const error = await repo
      .createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello from the first attempt",
        clientMsgId,
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BusinessError);
    expect((error as BusinessError).code).toBe("CONFLICT");
    expect(txSelect.selectMock).toHaveBeenCalledTimes(4);
  });

  it("throws CONVERSATION_NOT_FOUND when the conversation is missing", async () => {
    const { db, txSelect, insertMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({ conversationId, senderId, body: "Hello" }),
    ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("throws NOT_PARTICIPANT when the sender has left the conversation", async () => {
    const { db, txSelect, insertMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ kind: "GROUP" }])
      .mockResolvedValueOnce([{ leftAt: new Date("2026-09-01T00:00:00Z") }]);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({ conversationId, senderId, body: "Hello" }),
    ).rejects.toMatchObject({ code: "NOT_PARTICIPANT" });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("throws FRIENDSHIP_REQUIRED when the direct relation is not accepted", async () => {
    vi.mocked(lockDirectContact).mockRejectedValueOnce(new BusinessError("FRIENDSHIP_REQUIRED"));
    const { db, txSelect, insertMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ kind: "DIRECT" }])
      .mockResolvedValueOnce([{ leftAt: null }])
      .mockResolvedValueOnce([{ status: "PENDING" }]);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.createMessageWithConversationUpdate({
        conversationId,
        senderId,
        body: "Hello",
        requiredFriendship: { userAId: senderId, userBId: partnerId },
      }),
    ).rejects.toMatchObject({ code: "FRIENDSHIP_REQUIRED" });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("inserts the attachments and returns them on the new message", async () => {
    const { db, txSelect, insertMock, valuesMock, returningMock } = makeDb();
    mockActiveGroupMember(txSelect);
    const attachmentMessage: Message = { ...existingRow, kind: "IMAGE", body: null };
    returningMock.mockResolvedValueOnce([attachmentMessage]).mockResolvedValueOnce([attachmentRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.createMessageWithConversationUpdate({
      conversationId,
      senderId,
      kind: "IMAGE",
      clientMsgId,
      attachments: [
        {
          bucket: "lemon-media",
          objectKey: "msg/u1/a.jpg",
          fileName: "a.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 1234,
          kind: "IMAGE",
          width: 1200,
        },
      ],
    });

    expect(result).toEqual({
      message: { ...attachmentMessage, attachments: [attachmentRow] },
      isNew: true,
    });
    expect(insertMock).toHaveBeenCalledWith(messageAttachments);
    expect(valuesMock.mock.calls[1][0]).toEqual([
      {
        messageId: attachmentMessage.id,
        kind: "IMAGE",
        bucket: "lemon-media",
        objectKey: "msg/u1/a.jpg",
        fileName: "a.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 1234,
        width: 1200,
        height: null,
        durationMs: null,
        checksum: null,
      },
    ]);
  });
});

describe("MessagePgRepository.findTimeline", () => {
  it("does not query without a viewer", async () => {
    const { db, transactionMock } = makeDb();
    const repo = new MessagePgRepository(db);
    await expect(repo.findTimeline(conversationId, "")).resolves.toEqual({
      items: [],
      hasMore: false,
      authorized: false,
    });
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("uses a repeatable-read snapshot and locks membership before reading the timeline", async () => {
    const { db, txSelect, txExecuteMock, transactionMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);
    await expect(repo.findTimeline(conversationId, senderId)).resolves.toEqual({
      items: [],
      hasMore: false,
      authorized: false,
    });
    expect(txExecuteMock).not.toHaveBeenCalled();
    expect(txSelect.forMock).toHaveBeenCalledWith("share");
    expect(transactionMock.mock.calls[0][1]).toEqual({ isolationLevel: "repeatable read" });
  });

  it("retries a wrapped serialization failure and reruns the whole transaction", async () => {
    const { db, txSelect, transactionMock } = makeDb();
    const serializationFailure = new Error("transaction failed", { cause: { code: "40001" } });
    transactionMock.mockRejectedValueOnce(serializationFailure);
    txSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.findTimeline(conversationId, senderId)).resolves.toMatchObject({
      authorized: false,
    });

    expect(transactionMock).toHaveBeenCalledTimes(2);
    expect(transactionMock.mock.calls[0][1]).toEqual({ isolationLevel: "repeatable read" });
    expect(transactionMock.mock.calls[1][1]).toEqual({ isolationLevel: "repeatable read" });
    expect(txSelect.selectMock).toHaveBeenCalledTimes(1);
  });

  it("stops after the bounded number of serialization retries", async () => {
    const { db, transactionMock } = makeDb();
    const failures = [1, 2, 3].map(() => ({ code: "40001" }));
    transactionMock
      .mockRejectedValueOnce(failures[0])
      .mockRejectedValueOnce(failures[1])
      .mockRejectedValueOnce(failures[2]);
    const repo = new MessagePgRepository(db);

    await expect(repo.findTimeline(conversationId, senderId)).rejects.toBe(failures[2]);

    expect(transactionMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry unrelated transaction errors", async () => {
    const { db, transactionMock } = makeDb();
    const failure = { code: "08006", message: "connection failure" };
    transactionMock.mockRejectedValueOnce(failure);
    const repo = new MessagePgRepository(db);

    await expect(repo.findTimeline(conversationId, senderId)).rejects.toBe(failure);

    expect(transactionMock).toHaveBeenCalledOnce();
  });

  it("applies viewer boundary, per-user hiding and both cursor bounds in one page query", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([{ id: conversationId }]);
    const repo = new MessagePgRepository(db);
    await expect(
      repo.findTimeline(conversationId, senderId, messageId, 10, partnerId),
    ).resolves.toMatchObject({ items: [], authorized: true, hasMore: false });
    const page = render(txExecuteMock.mock.calls[0][0]);
    expect(page.sql).toContain("message_tombstones");
    expect(page.sql).toContain("message_hidden_for_users");
    expect(page.sql).toContain("history_boundary_created_at");
    expect(page.sql).toContain("ROW(m.created_at, m.id) <");
    expect(page.sql).toContain("ROW(t.created_at, t.id) <");
    expect(page.sql).toContain("ROW(m.created_at, m.id) >");
    expect(page.sql).toContain("ROW(t.created_at, t.id) >");
    expect(page.sql.indexOf("ROW(m.created_at, m.id) <")).toBeLessThan(
      page.sql.indexOf("UNION ALL"),
    );
    expect(page.sql.indexOf("ROW(t.created_at, t.id) <")).toBeGreaterThan(
      page.sql.indexOf("UNION ALL"),
    );
    expect(
      page.sql.indexOf("ORDER BY m.created_at ASC NULLS FIRST, m.id ASC NULLS FIRST"),
    ).toBeLessThan(page.sql.indexOf("UNION ALL"));
    expect(
      page.sql.indexOf("ORDER BY t.created_at ASC NULLS FIRST, t.id ASC NULLS FIRST"),
    ).toBeGreaterThan(page.sql.indexOf("UNION ALL"));
    expect(
      page.sql.match(
        /ORDER BY (?:m|t|feed)\.created_at ASC NULLS FIRST, (?:m|t|feed)\.id ASC NULLS FIRST/g,
      ),
    ).toHaveLength(4);
    expect(page.sql.match(/LIMIT \$\d+/g)).toHaveLength(3);
    expect(page.params.filter((param) => param === 11)).toHaveLength(3);
    expect(page.sql).not.toContain("ROW(feed.created_at, feed.id)");
  });

  it("uses NULLS LAST for descending timeline orderings", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([{ id: conversationId }]);
    const repo = new MessagePgRepository(db);

    await repo.findTimeline(conversationId, senderId);

    const page = render(txExecuteMock.mock.calls[0][0]);
    expect(
      page.sql.match(
        /ORDER BY (?:m|t|feed)\.created_at DESC NULLS LAST, (?:m|t|feed)\.id DESC NULLS LAST/g,
      ),
    ).toHaveLength(4);
  });

  it("hydrates live messages and their attachments, reactions, and calls without extra star reads", async () => {
    const { db, txSelect, txExecuteMock, transactionMock } = makeDb();
    const callId = "0193a2b1-0000-7000-8000-000000000050";
    const call = { id: callId, media: "VOICE" };
    txSelect.limitMock.mockResolvedValueOnce([{ id: conversationId }]);
    txExecuteMock
      .mockResolvedValueOnce({
        rows: [
          {
            id: messageId,
            source: "message",
            message_id: messageId,
            message_conversation_id: conversationId,
            message_sender_id: senderId,
            message_kind: "CALL",
            message_body: null,
            message_reply_to_id: null,
            message_story_id: null,
            message_call_id: callId,
            message_story_preview: null,
            message_client_msg_id: clientMsgId,
            message_is_forwarded: false,
            message_edited_at: null,
            message_deleted_at: null,
            message_created_at: existingRow.createdAt,
            tombstone_id: null,
            tombstone_conversation_id: null,
            tombstone_sender_id: null,
            tombstone_kind: null,
            tombstone_created_at: null,
            tombstone_deleted_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            detail_type: "attachment",
            message_id: messageId,
            id: attachmentRow.id,
            kind: attachmentRow.kind,
            object_key: attachmentRow.objectKey,
            file_name: attachmentRow.fileName,
            mime_type: attachmentRow.mimeType,
            size_bytes: String(attachmentRow.sizeBytes),
            width: attachmentRow.width,
            height: attachmentRow.height,
            duration_ms: attachmentRow.durationMs,
          },
          {
            detail_type: "reaction",
            message_id: messageId,
            user_id: reactionRow.userId,
            emoji: reactionRow.emoji,
            reaction_created_at: reactionRow.createdAt.toISOString(),
          },
          {
            detail_type: "call",
            message_id: callId,
            id: callId,
            conversation_id: conversationId,
            caller_id: senderId,
            callee_id: partnerId,
            media: "VOICE",
            status: "COMPLETED",
            started_at: "2026-10-19T01:00:00.000Z",
            answered_at: "2026-10-19T01:01:00.000Z",
            ended_at: "2026-10-19T01:02:00.000Z",
            end_reason: "NORMAL",
            duration_secs: 60,
          },
        ],
      });
    const repo = new MessagePgRepository(db);

    const result = await repo.findTimeline(conversationId, senderId);

    expect(result.items).toMatchObject([
      {
        ...existingRow,
        kind: "CALL",
        body: null,
        callId,
        attachments: [{ id: attachmentRow.id, objectKey: attachmentRow.objectKey }],
        reactions: [{ messageId, userId: senderId, emoji: "❤️", createdAt: reactionRow.createdAt }],
        call: {
          ...call,
          conversationId,
          callerId: senderId,
          calleeId: partnerId,
          status: "COMPLETED",
          startedAt: new Date("2026-10-19T01:00:00.000Z"),
          answeredAt: new Date("2026-10-19T01:01:00.000Z"),
          endedAt: new Date("2026-10-19T01:02:00.000Z"),
          endReason: "NORMAL",
          durationSecs: 60,
        },
      },
    ]);
    expect(result.items[0].attachments?.[0].sizeBytes).toBe(attachmentRow.sizeBytes);
    expect(result.items[0].createdAt).toBeInstanceOf(Date);
    expect(result.items[0].call?.startedAt).toBeInstanceOf(Date);
    expect(txExecuteMock).toHaveBeenCalledTimes(2); // page + one batched detail query
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(transactionMock.mock.calls[0][1]).toEqual({ isolationLevel: "repeatable read" });
    expect(txSelect.selectMock).toHaveBeenCalledTimes(1); // membership only
    const details = render(txExecuteMock.mock.calls[1][0]);
    expect(details.sql).toContain("UNION ALL");
    const detailsSql = details.sql.toLowerCase();
    expect(detailsSql).toMatch(
      /from message_attachments\s+where "message_attachments"\."message_id" in/,
    );
    expect(detailsSql).toMatch(
      /from message_reactions\s+where "message_reactions"\."message_id" in/,
    );
    expect(detailsSql).toMatch(/from calls\s+left join/);
    expect(detailsSql).toContain("message_reactions.created_at");
    expect(detailsSql).toContain('where "calls"."id" in');
    expect(details.sql).not.toMatch(/SELECT\s+\*/i);
    expect(details.params).toContain(messageId);
    expect(details.params).toContain(callId);
  });

  it("clamps requested page size and over-fetches to detect more rows", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    txSelect.limitMock.mockResolvedValue([{ id: conversationId }]);
    const repo = new MessagePgRepository(db);
    await repo.findTimeline(conversationId, senderId, undefined, 0);
    await repo.findTimeline(conversationId, senderId, undefined, 999);
    expect(render(txExecuteMock.mock.calls[0][0]).params).toContain(2);
    expect(render(txExecuteMock.mock.calls[1][0]).params).toContain(MAX_MESSAGE_PAGE_SIZE + 1);
  });

  it("returns a revoked metadata row without loading attachments", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    const deletedAt = new Date("2026-10-19T01:00:00Z");
    txSelect.limitMock.mockResolvedValueOnce([{ id: conversationId }]);
    txExecuteMock.mockResolvedValueOnce({
      rows: [
        {
          id: messageId,
          source: "tombstone",
          message_id: null,
          message_conversation_id: null,
          message_sender_id: null,
          message_kind: null,
          message_body: null,
          message_reply_to_id: null,
          message_story_id: null,
          message_call_id: null,
          message_story_preview: null,
          message_client_msg_id: null,
          message_is_forwarded: null,
          message_edited_at: null,
          message_deleted_at: null,
          message_created_at: null,
          tombstone_id: messageId,
          tombstone_conversation_id: conversationId,
          tombstone_sender_id: senderId,
          tombstone_kind: "IMAGE",
          tombstone_created_at: existingRow.createdAt,
          tombstone_deleted_at: deletedAt,
        },
      ],
    });
    const repo = new MessagePgRepository(db);
    const result = await repo.findTimeline(conversationId, senderId);
    expect(result.items).toMatchObject([{ id: messageId, body: null, deletedAt }]);
    expect(result.items[0]).not.toHaveProperty("objectKey");
    expect(txSelect.selectMock).toHaveBeenCalledTimes(1); // membership only; tombstone came with the page
    expect(txExecuteMock).toHaveBeenCalledTimes(1);
    const page = render(txExecuteMock.mock.calls[0][0]);
    expect(page.sql).toContain("m.body AS message_body");
    expect(page.sql).toContain("t.deleted_at AS tombstone_deleted_at");
    expect(page.sql).not.toMatch(/SELECT\s+\*/i);
  });
});

describe("MessagePgRepository.resolveWriteMiss", () => {
  it("scopes the read to id, conversation and sender without filtering revoked rows", async () => {
    const { db, dbSelect } = makeDb();
    const revokedRow: Message = {
      ...existingRow,
      body: null,
      deletedAt: new Date("2026-10-19T01:00:00Z"),
    };
    dbSelect.limitMock.mockResolvedValueOnce([{ message: revokedRow }]);
    const repo = new MessagePgRepository(db);

    const result = await repo.resolveWriteMiss(messageId, senderId, conversationId);

    expect(result).toEqual(revokedRow);
    expect(dbSelect.fromMock).toHaveBeenCalledWith(messages);
    expect(dbSelect.limitMock).toHaveBeenCalledWith(1);
    const lookup = render(dbSelect.whereMock.mock.calls[0][0]);
    expect(lookup.sql).toContain('"messages"."id" =');
    expect(lookup.sql).toContain('"messages"."conversation_id" =');
    expect(lookup.sql).toContain('"messages"."sender_id" =');
    expect(lookup.sql).not.toContain("deleted_at");
    expect(lookup.params).toEqual([messageId, conversationId, senderId, senderId]);
    expect(lookup.sql).toContain("message_hidden_for_users");
  });

  it("returns null when no row matches the write scope", async () => {
    const { db, dbSelect } = makeDb();
    dbSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    const result = await repo.resolveWriteMiss(messageId, senderId, conversationId);

    expect(result).toBeNull();
    const lookup = render(dbSelect.whereMock.mock.calls[0][0]);
    expect(lookup.params).toEqual([messageId, conversationId, senderId, senderId]);
    expect(lookup.sql).toContain("message_hidden_for_users");
  });
});

describe("MessagePgRepository.reactMessage", () => {
  function activeMembership(
    txSelect: ReturnType<typeof makeDb>["txSelect"],
    kind: "GROUP" | "DIRECT",
  ) {
    return txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId, deletedAt: null }])
      .mockResolvedValueOnce([{ kind }])
      .mockResolvedValueOnce([{ userId: senderId }]);
  }

  it("throws MESSAGE_NOT_FOUND when message does not exist", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]); // find message
    const repo = new MessagePgRepository(db);

    await expect(repo.reactMessage(senderId, messageId, "❤️")).rejects.toThrow(
      new BusinessError("MESSAGE_NOT_FOUND"),
    );
  });

  it("throws MESSAGE_NOT_FOUND when message is revoked", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([
      { conversationId, deletedAt: new Date("2026-10-19T01:00:00Z") },
    ]);
    const repo = new MessagePgRepository(db);

    await expect(repo.reactMessage(senderId, messageId, "❤️")).rejects.toThrow(
      new BusinessError("MESSAGE_NOT_FOUND"),
    );
  });

  it("throws NOT_PARTICIPANT when user is not an active participant", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([{ conversationId, deletedAt: null }]); // msg exists
    txSelect.limitMock.mockResolvedValueOnce([{ kind: "GROUP" }]); // conversation exists
    txSelect.limitMock.mockResolvedValueOnce([]); // no participant
    const repo = new MessagePgRepository(db);

    await expect(repo.reactMessage(senderId, messageId, "❤️")).rejects.toThrow(
      new BusinessError("NOT_PARTICIPANT"),
    );
  });

  it("checks hidden and history-boundary visibility before writing", async () => {
    const { db, txSelect, insertMock, deleteMock } = makeDb();
    activeMembership(txSelect, "GROUP").mockResolvedValueOnce([]);

    await expect(
      new MessagePgRepository(db).reactMessage(senderId, messageId, "❤️"),
    ).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });

    const visibility = render(txSelect.whereMock.mock.calls[3][0]);
    expect(visibility.sql).toContain('"message_hidden_for_users"');
    expect(visibility.sql).toContain('"history_boundary_created_at"');
    expect(txSelect.forMock).toHaveBeenNthCalledWith(1, "share");
    expect(txSelect.forMock).toHaveBeenNthCalledWith(2, "share");
    expect(txSelect.forMock).toHaveBeenNthCalledWith(3, "update", { of: messages });
    expect(insertMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("removes reaction when reacting with the same emoji (toggle off)", async () => {
    const { db, txSelect, deleteMock, deleteWhereMock } = makeDb();
    activeMembership(txSelect, "GROUP").mockResolvedValueOnce([{ kind: "TEXT" }]);
    txSelect.limitMock.mockResolvedValueOnce([{ emoji: "❤️", userId: senderId }]); // existing reaction
    txSelect.limitMock.mockResolvedValueOnce([]); // allReactions after removal
    const repo = new MessagePgRepository(db);

    const result = await repo.reactMessage(senderId, messageId, "❤️");

    expect(deleteMock).toHaveBeenCalledWith(messageReactions);
    expect(deleteWhereMock).toHaveBeenCalled();
    expect(txSelect.forMock).toHaveBeenCalledWith("update", { of: messages });
    expect(result).toEqual({ reactions: [], conversationId, messageKind: "TEXT" });
  });

  it("upserts reaction when reacting with a new or different emoji", async () => {
    const { db, txSelect, insertMock, valuesMock, dbOnConflictMock } = makeDb();
    activeMembership(txSelect, "GROUP").mockResolvedValueOnce([{ kind: "TEXT" }]);
    txSelect.limitMock.mockResolvedValueOnce([{ emoji: "👍", userId: senderId }]); // existing reaction differs
    txSelect.limitMock.mockResolvedValueOnce([
      { emoji: "❤️", userId: senderId, createdAt: reactionRow.createdAt },
      { emoji: "❤️", userId: "user-2", createdAt: reactionRow.createdAt },
    ]); // allReactions query
    const repo = new MessagePgRepository(db);

    const result = await repo.reactMessage(senderId, messageId, "❤️");

    expect(insertMock).toHaveBeenCalledWith(messageReactions);
    expect(valuesMock).toHaveBeenCalledWith({
      messageId,
      userId: senderId,
      emoji: "❤️",
      createdAt: expect.anything(),
    });
    const inserted = valuesMock.mock.calls[0]![0] as { createdAt: SQL };
    expect(render(inserted.createdAt).sql).toBe("clock_timestamp()");
    expect(render(dbOnConflictMock.mock.calls[0]![0].set.createdAt as SQL).sql).toBe(
      "clock_timestamp()",
    );
    expect(txSelect.selectMock).toHaveBeenLastCalledWith({
      emoji: messageReactions.emoji,
      userId: messageReactions.userId,
      createdAt: messageReactions.createdAt,
    });
    expect(dbOnConflictMock).toHaveBeenCalled();
    expect(result.conversationId).toBe(conversationId);
    expect(result.reactions).toHaveLength(1);
    expect(result.reactions[0].emoji).toBe("❤️");
    expect(result.reactions[0].count).toBe(2);
  });

  it("rejects a direct reaction if the friendship is blocked under the transaction lock", async () => {
    vi.mocked(lockDirectContact).mockRejectedValueOnce(new BusinessError("CONTACT_UNAVAILABLE"));
    const { db, txSelect, transactionMock } = makeDb();
    activeMembership(txSelect, "DIRECT")
      .mockResolvedValueOnce([{ id: partnerId }])
      .mockResolvedValueOnce([{ status: "BLOCKED" }]);
    const repo = new MessagePgRepository(db);

    await expect(repo.reactMessage(senderId, messageId, "❤️")).rejects.toMatchObject({
      code: "CONTACT_UNAVAILABLE",
    });
    expect(transactionMock).toHaveBeenCalledOnce();
    expect(lockDirectContact).toHaveBeenCalledWith(expect.anything(), conversationId, senderId);
  });

  it("allows reaction to a direct call marker when the friendship is accepted under the lock", async () => {
    const { db, txSelect, insertMock } = makeDb();
    vi.mocked(lockDirectContact).mockResolvedValueOnce(partnerId);
    activeMembership(txSelect, "DIRECT").mockResolvedValueOnce([{ kind: "CALL" }]);
    txSelect.limitMock.mockResolvedValueOnce([]); // no existing reaction
    txSelect.limitMock.mockResolvedValueOnce([
      { emoji: "❤️", userId: senderId, createdAt: reactionRow.createdAt },
    ]); // allReactions
    const repo = new MessagePgRepository(db);

    const result = await repo.reactMessage(senderId, messageId, "❤️");

    expect(insertMock).toHaveBeenCalledWith(messageReactions);
    expect(result).toEqual({
      reactions: [{ emoji: "❤️", count: 1, userIds: [senderId] }],
      conversationId,
      messageKind: "CALL",
      directPartnerId: partnerId,
    });
  });

  it("does not bypass contact authorization when the direct partner has left", async () => {
    const { db, txSelect, insertMock } = makeDb();
    activeMembership(txSelect, "DIRECT");
    vi.mocked(lockDirectContact).mockRejectedValueOnce(new BusinessError("CONTACT_UNAVAILABLE"));
    await expect(
      new MessagePgRepository(db).reactMessage(senderId, messageId, "❤️"),
    ).rejects.toMatchObject({ code: "CONTACT_UNAVAILABLE" });
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe("MessagePgRepository.findReplyTargets", () => {
  it("projects only the reply target fields consumed by responses", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ userId: senderId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await repo.findReplyTargets(conversationId, [messageId], senderId);

    expect(txSelect.selectMock).toHaveBeenCalledWith({
      id: messages.id,
      senderId: messages.senderId,
      kind: messages.kind,
      body: messages.body,
      deletedAt: messages.deletedAt,
      storyPreview: messages.storyPreview,
    });
  });

  it("returns an empty list without querying when no ids are given", async () => {
    const { db, txSelect } = makeDb();
    const repo = new MessagePgRepository(db);

    await expect(repo.findReplyTargets(conversationId, [], senderId)).resolves.toEqual([]);
    expect(txSelect.selectMock).not.toHaveBeenCalled();
  });

  it("returns an empty list without querying when the viewer id is missing", async () => {
    const { db, txSelect } = makeDb();
    const repo = new MessagePgRepository(db);

    await expect(repo.findReplyTargets(conversationId, [messageId], "")).resolves.toEqual([]);
    expect(txSelect.selectMock).not.toHaveBeenCalled();
  });

  it("excludes hidden messages and enforces the history boundary for reply targets", async () => {
    const { db, txSelect } = makeDb();
    const target: ReplyTargetMessage = {
      id: messageId,
      senderId,
      kind: "TEXT",
      body: "Hello from the first attempt",
      deletedAt: null,
      storyPreview: null,
    };
    txSelect.limitMock
      .mockResolvedValueOnce([{ userId: senderId }])
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.findReplyTargets(conversationId, [messageId], senderId)).resolves.toEqual([
      { ...target, attachments: [] },
    ]);

    const where = render(txSelect.whereMock.mock.calls[2][0]);
    expect(where.sql).toContain('"messages"."id" in');
    expect(where.sql).toContain('"message_hidden_for_users"."user_id" =');
    expect(where.sql).toContain(
      '"conversation_participants"."history_boundary_message_id" IS NOT NULL',
    );
    expect(where.params).toEqual([conversationId, messageId, senderId]);
  });

  it("groups attachment rows per target in createdAt order", async () => {
    const { db, txSelect } = makeDb();
    const targetA: ReplyTargetMessage = {
      id: "target-a",
      senderId,
      kind: "TEXT",
      body: "First",
      deletedAt: null,
      storyPreview: null,
    };
    const targetB: ReplyTargetMessage = {
      id: "target-b",
      senderId,
      kind: "TEXT",
      body: "Second",
      deletedAt: null,
      storyPreview: null,
    };
    const attachmentB = {
      id: "att-b",
      messageId: "target-b",
      kind: "IMAGE",
      objectKey: "key-b",
      fileName: "b.jpg",
      mimeType: "image/jpeg",
      width: 800,
      height: 600,
      durationMs: null,
    };
    const attachmentA = {
      id: "att-a",
      messageId: "target-a",
      kind: "AUDIO",
      objectKey: "key-a",
      fileName: "a.webm",
      mimeType: "audio/webm",
      width: null,
      height: null,
      durationMs: 4500,
    };
    txSelect.limitMock
      .mockResolvedValueOnce([{ userId: senderId }])
      .mockResolvedValueOnce([targetA, targetB])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([attachmentB, attachmentA]);
    const repo = new MessagePgRepository(db);

    await expect(
      repo.findReplyTargets(conversationId, ["target-a", "target-b"], senderId),
    ).resolves.toEqual([
      { ...targetA, attachments: [attachmentA] },
      { ...targetB, attachments: [attachmentB] },
    ]);

    expect(txSelect.selectMock).toHaveBeenCalledWith({
      id: messageAttachments.id,
      messageId: messageAttachments.messageId,
      kind: messageAttachments.kind,
      objectKey: messageAttachments.objectKey,
      fileName: messageAttachments.fileName,
      mimeType: messageAttachments.mimeType,
      width: messageAttachments.width,
      height: messageAttachments.height,
      durationMs: messageAttachments.durationMs,
    });
    const where = render(txSelect.whereMock.mock.calls[5][0]);
    expect(where.sql).toContain('"message_attachments"."message_id" in');
    expect(where.params).toEqual(["target-a", "target-b"]);
    expect(txSelect.orderByMock).toHaveBeenCalledWith(
      asc(messageAttachments.createdAt),
      asc(messageAttachments.id),
    );
  });
});

describe("MessagePgRepository.findSenderProfiles", () => {
  it("returns no profiles without querying when the sender id list is empty", async () => {
    const { db, dbSelect } = makeDb();
    const repo = new MessagePgRepository(db);

    await expect(repo.findSenderProfiles([])).resolves.toEqual([]);
    expect(dbSelect.selectMock).not.toHaveBeenCalled();
  });

  it("selects profile fields for the deduplicated sender ids", async () => {
    const { db, dbSelect } = makeDb();
    const profile = { id: senderId, username: "alice", fullName: "Alice", avatarUrl: null };
    dbSelect.limitMock.mockResolvedValueOnce([profile]);
    const repo = new MessagePgRepository(db);

    const result = await repo.findSenderProfiles([senderId, partnerId, senderId]);

    expect(result).toEqual([profile]);
    expect(dbSelect.selectMock).toHaveBeenCalledWith({
      id: users.id,
      username: users.username,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
    });
    expect(dbSelect.fromMock).toHaveBeenCalledWith(users);
    const where = render(dbSelect.whereMock.mock.calls[0][0]);
    expect(where.sql).toContain('"users"."id" in');
    expect(where.params).toEqual([senderId, partnerId]);
  });
});

describe("MessagePgRepository.hideForUser", () => {
  it("throws MESSAGE_NOT_FOUND when the message does not exist", async () => {
    const { db, txSelect, returningMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.hideForUser(messageId, senderId)).rejects.toMatchObject({
      code: "MESSAGE_NOT_FOUND",
    });
    expect(returningMock).not.toHaveBeenCalled();
  });

  it("throws MESSAGE_NOT_FOUND when the conversation has been deleted", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([{ conversationId }]).mockResolvedValueOnce([]); // soft-deleted conversation
    const repo = new MessagePgRepository(db);

    await expect(repo.hideForUser(messageId, senderId)).rejects.toMatchObject({
      code: "MESSAGE_NOT_FOUND",
    });
  });

  it("throws MESSAGE_NOT_FOUND when the viewer is not an active participant", async () => {
    const { db, txSelect } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([{ id: conversationId }])
      .mockResolvedValueOnce([]); // no active membership
    const repo = new MessagePgRepository(db);

    await expect(repo.hideForUser(messageId, senderId)).rejects.toMatchObject({
      code: "MESSAGE_NOT_FOUND",
    });
  });

  it("throws MESSAGE_NOT_FOUND when the message predates the viewer's history window", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([{ id: conversationId }])
      .mockResolvedValueOnce([
        { historyBoundaryMessageId: boundaryId, historyBoundaryCreatedAt: joinedAt, joinedAt },
      ])
      .mockResolvedValueOnce([{ conversationId }]);
    txExecuteMock.mockResolvedValueOnce({ rows: [] });
    const repo = new MessagePgRepository(db);

    await expect(repo.hideForUser(messageId, senderId)).rejects.toMatchObject({
      code: "MESSAGE_NOT_FOUND",
    });
    const eligible = render(txExecuteMock.mock.calls[0][0]);
    expect(eligible.sql).toContain("ROW(record.created_at, record.id) >");
    expect(eligible.params).toContain(messageId);
    expect(eligible.params).toContain(boundaryId);
  });

  it("re-resolves a live message to its tombstone after acquiring the conversation lock", async () => {
    const { db, txSelect, txExecuteMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([{ id: conversationId }])
      .mockResolvedValueOnce([
        {
          historyBoundaryMessageId: null,
          historyBoundaryCreatedAt: null,
          historyBoundaryWasEmpty: true,
          joinedAt,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ conversationId }]);
    txExecuteMock.mockResolvedValueOnce({ rows: [{ id: messageId }] });
    const repo = new MessagePgRepository(db);

    await repo.hideForUser(messageId, senderId);

    const eligibility = render(txExecuteMock.mock.calls[0][0]);
    expect(eligibility.sql).toContain("FROM message_tombstones record");
    expect(eligibility.sql).toContain("FOR SHARE");
    expect(eligibility.sql).toContain("$7::uuid IS NULL AND $8 = true");
  });

  it("hides the message and bumps the unread revision on the first hide", async () => {
    const {
      db,
      txSelect,
      txExecuteMock,
      insertMock,
      valuesMock,
      returningMock,
      updateMock,
      setMock,
      updateWhereMock,
    } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([{ id: conversationId }])
      .mockResolvedValueOnce([
        {
          historyBoundaryMessageId: null,
          historyBoundaryCreatedAt: null,
          historyBoundaryWasEmpty: false,
          joinedAt,
        },
      ])
      .mockResolvedValueOnce([{ conversationId }]);
    txExecuteMock.mockResolvedValueOnce({ rows: [{ id: messageId }] });
    returningMock.mockResolvedValueOnce([{ messageId }]);
    const repo = new MessagePgRepository(db);

    const result = await repo.hideForUser(messageId, senderId);

    expect(result).toEqual({ conversationId, inserted: true });
    expect(insertMock).toHaveBeenCalledWith(messageHiddenForUsers);
    expect(valuesMock).toHaveBeenCalledWith({ messageId, userId: senderId });
    expect(updateMock).toHaveBeenCalledWith(conversations);
    const values = setMock.mock.calls[0][0] as { unreadRevision: SQL };
    expect(render(values.unreadRevision).sql).toContain('"conversations"."unread_revision" + 1');
    expect(render(updateWhereMock.mock.calls[0][0]).params).toEqual([conversationId]);
    const eligible = render(txExecuteMock.mock.calls[0][0]);
    expect(eligible.sql).toContain("record.created_at >");
    expect(eligible.sql).toContain("ROW(record.created_at, record.id) > ROW(");
    expect(eligible.sql).toContain("FOR SHARE");
    expect(eligible.params).toEqual(
      expect.arrayContaining([messageId, conversationId, false, joinedAt]),
    );
  });

  it("is idempotent and skips the unread bump when the message is already hidden", async () => {
    const { db, txSelect, txExecuteMock, returningMock, updateMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([{ id: conversationId }])
      .mockResolvedValueOnce([
        {
          historyBoundaryMessageId: null,
          historyBoundaryCreatedAt: null,
          historyBoundaryWasEmpty: false,
          joinedAt,
        },
      ])
      .mockResolvedValueOnce([{ conversationId }]);
    txExecuteMock.mockResolvedValueOnce({ rows: [{ id: messageId }] });
    returningMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    const result = await repo.hideForUser(messageId, senderId);

    expect(result).toEqual({ conversationId, inserted: false });
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe("MessagePgRepository.findById", () => {
  it("returns null when the message does not exist", async () => {
    const { db, dbSelect } = makeDb();
    dbSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.findById(messageId)).resolves.toBeNull();
    expect(dbSelect.limitMock).toHaveBeenCalledWith(1);
  });

  it("returns the bare message without detail queries when includeDetails is false", async () => {
    const { db, dbSelect } = makeDb();
    dbSelect.limitMock.mockResolvedValueOnce([existingRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.findById(messageId, false);

    expect(result).toEqual(existingRow);
    expect(dbSelect.selectMock).toHaveBeenCalledTimes(1);
  });

  it("attaches the message's attachments and reactions when includeDetails is true", async () => {
    const { db, dbSelect } = makeDb();
    dbSelect.limitMock
      .mockResolvedValueOnce([existingRow])
      .mockResolvedValueOnce([attachmentRow])
      .mockResolvedValueOnce([reactionRow]);
    const repo = new MessagePgRepository(db);

    const result = await repo.findById(messageId);

    expect(result).toEqual({
      ...existingRow,
      attachments: [attachmentRow],
      reactions: [reactionRow],
    });
    const attachmentLookup = render(dbSelect.whereMock.mock.calls[1][0]);
    expect(attachmentLookup.sql).toContain('"message_attachments"."message_id" =');
    expect(attachmentLookup.params).toEqual([messageId]);
    const reactionLookup = render(dbSelect.whereMock.mock.calls[2][0]);
    expect(reactionLookup.sql).toContain('"message_reactions"."message_id" =');
    expect(reactionLookup.params).toEqual([messageId]);
    expect(dbSelect.selectMock).toHaveBeenLastCalledWith({
      messageId: messageReactions.messageId,
      userId: messageReactions.userId,
      emoji: messageReactions.emoji,
      createdAt: messageReactions.createdAt,
    });
  });
});

describe("MessagePgRepository.updateBody", () => {
  it("returns null when the message does not exist", async () => {
    const { db, txSelect, updateMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.updateBody(messageId, senderId, "Edited")).resolves.toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns null when the sender is not an active participant", async () => {
    const { db, txSelect, updateMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([]) // conversation row lock
      .mockResolvedValueOnce([]); // no active membership
    const repo = new MessagePgRepository(db);

    await expect(repo.updateBody(messageId, senderId, "Edited")).resolves.toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
    const participant = render(txSelect.whereMock.mock.calls[2][0]);
    expect(participant.sql).toContain('"conversation_participants"."left_at" is null');
    expect(participant.params).toEqual([conversationId, senderId]);
  });

  it("returns null when the message is already revoked", async () => {
    const { db, txSelect, updateMock, updateWhereMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: senderId }]);
    const repo = new MessagePgRepository(db);

    await expect(repo.updateBody(messageId, senderId, "Edited")).resolves.toBeNull();
    expect(updateMock).toHaveBeenCalledWith(messages);
    const scoped = render(updateWhereMock.mock.calls[0][0]);
    expect(scoped.sql).toContain('"messages"."deleted_at" is null');
    expect(scoped.params).toEqual([messageId, senderId, "CALL", senderId, senderId]);
    expect(scoped.sql).toContain("message_hidden_for_users");
    expect(scoped.sql).toContain("history_boundary_created_at");
  });

  it("edits the body and refreshes the preview of the conversation's last message", async () => {
    const { db, txSelect, updateMock, setMock, updateWhereMock, updateReturningMock } = makeDb();
    const body = "x".repeat(100);
    const edited: Message = {
      ...existingRow,
      body,
      editedAt: new Date("2026-10-19T02:00:00Z"),
    };
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: senderId }]);
    updateReturningMock.mockResolvedValueOnce([edited]);
    const repo = new MessagePgRepository(db);

    const result = await repo.updateBody(messageId, senderId, body);

    expect(result).toEqual(edited);
    expect(updateMock).toHaveBeenNthCalledWith(1, messages);
    expect(updateMock).toHaveBeenNthCalledWith(2, conversations);
    const messageValues = setMock.mock.calls[0][0] as { body: string; editedAt: SQL };
    expect(messageValues.body).toBe(body);
    expect(render(messageValues.editedAt).sql).toBe("now()");
    const conversationValues = setMock.mock.calls[1][0] as { lastMessagePreview: string };
    expect(conversationValues.lastMessagePreview).toBe("x".repeat(80));
    expect(render(updateWhereMock.mock.calls[1][0]).params).toEqual([conversationId, messageId]);
  });
});

describe("MessagePgRepository.softDelete", () => {
  it("returns null when the message does not exist", async () => {
    const { db, txSelect, updateMock } = makeDb();
    txSelect.limitMock.mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.softDelete(messageId, senderId)).resolves.toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns null when the sender is not an active participant", async () => {
    const { db, txSelect, updateMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const repo = new MessagePgRepository(db);

    await expect(repo.softDelete(messageId, senderId)).resolves.toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns null when the message has already been revoked", async () => {
    const { db, txSelect, updateMock, updateWhereMock } = makeDb();
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: senderId }]);
    const repo = new MessagePgRepository(db);

    await expect(repo.softDelete(messageId, senderId)).resolves.toBeNull();
    expect(updateMock).toHaveBeenCalledWith(messages);
    const scoped = render(updateWhereMock.mock.calls[0][0]);
    expect(scoped.sql).toContain('"messages"."deleted_at" is null');
    expect(scoped.params).toEqual([messageId, senderId, senderId, senderId]);
    expect(scoped.sql).toContain("message_hidden_for_users");
    expect(scoped.sql).toContain("history_boundary_created_at");
  });

  it("revokes the message and marks the conversation preview as revoked", async () => {
    const { db, txSelect, updateMock, setMock, updateWhereMock, updateReturningMock } = makeDb();
    const revoked: Message = {
      ...existingRow,
      body: null,
      deletedAt: new Date("2026-10-19T01:00:00Z"),
    };
    txSelect.limitMock
      .mockResolvedValueOnce([{ conversationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: senderId }]);
    updateReturningMock.mockResolvedValueOnce([revoked]);
    const repo = new MessagePgRepository(db);

    const result = await repo.softDelete(messageId, senderId);

    expect(result).toEqual(revoked);
    expect(updateMock).toHaveBeenNthCalledWith(1, messages);
    expect(updateMock).toHaveBeenNthCalledWith(2, conversations);
    const messageValues = setMock.mock.calls[0][0] as { deletedAt: SQL };
    expect(render(messageValues.deletedAt).sql).toBe("now()");
    const conversationValues = setMock.mock.calls[1][0] as {
      unreadRevision: SQL;
      lastMessagePreview: SQL;
    };
    expect(render(conversationValues.unreadRevision).sql).toContain(
      '"conversations"."unread_revision" + 1',
    );
    const preview = render(conversationValues.lastMessagePreview);
    expect(preview.sql).toContain('CASE WHEN "conversations"."last_message_id" =');
    expect(preview.params).toEqual([messageId, MESSAGE_REVOKED_PREVIEW_TOKEN]);
    expect(render(updateWhereMock.mock.calls[1][0]).params).toEqual([revoked.conversationId]);
  });
});
