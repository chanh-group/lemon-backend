import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { messageVisibleToParticipant } from "../../../../src/domain/conversation/visibility.js";

const dialect = new PgDialect();

describe("messageVisibleToParticipant", () => {
  it("keeps all three visibility branches and the boundary subquery", () => {
    const rendered = dialect.sqlToQuery(messageVisibleToParticipant(sql`m.conversation_id = 'c1'`));

    expect(rendered.sql).toContain('"history_boundary_message_id" IS NOT NULL');
    expect(rendered.sql).toContain("ROW(");
    expect(rendered.sql).not.toContain("date_trunc");
    expect(rendered.sql).toContain('"history_boundary_was_empty" = true');
    expect(rendered.sql).toContain('"history_boundary_was_empty" = false');
    expect(rendered.sql).toContain('"joined_at"');
    expect(rendered.sql).toContain("m.conversation_id = 'c1'");
  });

  it("binds the conversation filter as a parameter", () => {
    const rendered = dialect.sqlToQuery(
      messageVisibleToParticipant(sql`m.conversation_id = ${"c1"}`),
    );

    expect(rendered.sql).toContain("m.conversation_id = $1");
    expect(rendered.params).toEqual(["c1"]);
  });

  it("supports caller-provided table aliases for boundary and message columns", () => {
    const rendered = dialect.sqlToQuery(
      messageVisibleToParticipant(
        sql`t.conversation_id = cp.conversation_id`,
        { createdAt: sql.raw("t.created_at"), id: sql.raw("t.id") },
        {
          messageId: sql.raw("cp.history_boundary_message_id"),
          createdAt: sql.raw("cp.history_boundary_created_at"),
          wasEmpty: sql.raw("cp.history_boundary_was_empty"),
          joinedAt: sql.raw("cp.joined_at"),
        },
      ),
    );

    expect(rendered.sql).toContain(
      "ROW(t.created_at, t.id) > ROW(cp.history_boundary_created_at, cp.history_boundary_message_id)",
    );
    expect(rendered.sql).toContain("cp.history_boundary_was_empty = true");
    expect(rendered.sql).toContain("t.created_at > cp.joined_at");
    expect(rendered.params).toEqual([]);
  });
});
