import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { testDatabase } from "../../helpers/pg.js";
import {
  conversations,
  conversationParticipants,
} from "../../../../src/domain/conversation/schema.js";
import {
  lockConversationForWrite,
  lockParticipantForWrite,
  type DbTx,
} from "../../../../src/domain/message/write-locks.pg.js";

describe("message write lock primitives", () => {
  it.each(["update", "share"] as const)(
    "uses the selected %s lock and active conversation scope",
    async (mode) => {
      const { db, rows, queries } = testDatabase();
      rows.push([["GROUP"]]);
      expect(
        await lockConversationForWrite(
          db as unknown as DbTx,
          "c",
          { kind: conversations.kind },
          { mode, activeOnly: true },
        ),
      ).toEqual({ kind: "GROUP" });
      expect(queries).toHaveLength(1);
      expect(queries[0]!.sql).toContain(`for ${mode}`);
      expect(queries[0]!.sql).toContain('"deleted_at" is null');
      expect(queries[0]!.sql).not.toContain('"avatar_url"');
      expect(queries[0]!.params).toEqual(["c", 1]);
    },
  );

  it("keeps the existing-row scope and reports missing rows without hiding transport errors", async () => {
    const { db, query, queries } = testDatabase();
    const tx = db as unknown as DbTx;
    expect(
      await lockConversationForWrite(tx, "c", { id: conversations.id }, { mode: "update" }),
    ).toBeUndefined();
    expect(queries[0]!.sql).not.toContain('"deleted_at"');
    const failure = new Error("database failure");
    query.mockRejectedValueOnce(failure);
    await expect(
      lockParticipantForWrite(tx, "c", "u", { userId: conversationParticipants.userId }),
    ).rejects.toMatchObject({ cause: failure });
  });

  it("locks the same transaction in conversation/participant order and preserves timestamp text", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["c"]], [["2026-12-10 00:00:00.123456+00"]]);
    const tx = db as unknown as DbTx;
    await lockConversationForWrite(tx, "c", { id: conversations.id }, { mode: "update" });
    const member = await lockParticipantForWrite(tx, "c", "u", {
      joinedAt: sql<string>`${conversationParticipants.joinedAt}::text`,
    });
    expect(member?.joinedAt).toBe("2026-12-10 00:00:00.123456+00");
    expect(queries.map(({ sql: query }) => query.match(/for (update|share)/)?.[1])).toEqual([
      "update",
      "share",
    ]);
    expect(queries[1]!.sql).toContain('"left_at" is null');
    expect(queries[1]!.params).toEqual(["c", "u", 1]);
    expect(queries.every(({ sql: query }) => !/begin|commit/i.test(query))).toBe(true);
  });

  it("leaves the send membership activity check to its caller", async () => {
    const { db, rows, queries } = testDatabase();
    const leftAt = new Date("2026-12-09T00:00:00Z");
    rows.push([[leftAt.toISOString()]]);
    const member = await lockParticipantForWrite(
      db as unknown as DbTx,
      "c",
      "u",
      { leftAt: conversationParticipants.leftAt },
      { activeOnly: false },
    );
    expect(member?.leftAt).toEqual(leftAt);
    expect(queries[0]!.sql).not.toContain('"left_at" is null');
  });
});
