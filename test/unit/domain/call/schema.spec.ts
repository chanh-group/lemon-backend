import { getTableColumns, type SQL } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import {
  callKindEnum,
  callParticipants,
  callParticipantStateEnum,
  calls,
} from "../../../../src/domain/call/schema.js";
import { users } from "../../../../src/domain/user/schema.js";

const dialect = new PgDialect();
const render = (value: SQL) => dialect.sqlToQuery(value).sql;

describe("Group call schema", () => {
  it("defaults existing and new direct calls to DIRECT while allowing a null group callee", () => {
    expect(callKindEnum.enumValues).toEqual(["DIRECT", "GROUP"]);
    const columns = getTableColumns(calls);
    expect(columns.kind.notNull).toBe(true);
    expect(columns.kind.default).toBe("DIRECT");
    expect(columns.callerId.notNull).toBe(true);
    expect(columns.calleeId.notNull).toBe(false);
    expect(columns.status.default).toBe("INITIATED");
    expect(columns.durationSecs.generated?.type).toBe("always");
    const calleeFk = getTableConfig(calls).foreignKeys.find((fk) =>
      fk.reference().columns.includes(calls.calleeId),
    );
    expect(calleeFk?.reference().foreignColumns).toEqual([users.id]);
    expect(calleeFk?.onDelete).toBe("cascade");
  });

  it("requires a callee only for DIRECT and preserves the self-call constraint", () => {
    const checks = getTableConfig(calls).checks;
    const callee = checks.find((check) => check.name === "calls_kind_callee_chk");
    expect(callee).toBeDefined();
    const condition = render(callee!.value);
    expect(condition).toContain(`"calls"."kind" = 'DIRECT' AND "calls"."callee_id" IS NOT NULL`);
    expect(condition).toContain(`"calls"."kind" = 'GROUP' AND "calls"."callee_id" IS NULL`);
    expect(render(checks.find((check) => check.name === "calls_no_self_chk")!.value)).toBe(
      '"calls"."caller_id" <> "calls"."callee_id"',
    );
  });

  it("separates direct and group statuses without using uncommitted enum values", () => {
    const check = getTableConfig(calls).checks.find(
      (item) => item.name === "calls_kind_status_chk",
    );
    expect(check).toBeDefined();
    const condition = render(check!.value);
    expect(condition).toContain(`"calls"."kind" = 'DIRECT' AND "calls"."status"::text IN`);
    expect(condition).toContain(`'INITIATED', 'RINGING', 'ACCEPTED'`);
    expect(condition).toContain(`"calls"."kind" = 'GROUP' AND "calls"."status"::text IN`);
    expect(condition).toContain(`'GROUP_INIT', 'GROUP_ACTIVE', 'COMPLETED'`);
  });

  it("allows only one open group call per conversation while excluding terminal and direct calls", () => {
    const index = getTableConfig(calls).indexes.find(
      (item) => item.config.name === "calls_group_open_uq",
    );
    expect(index?.config.unique).toBe(true);
    expect(index?.config.columns).toMatchObject([{ name: "conversation_id" }]);
    expect(render(index!.config.where!)).toBe(
      `"calls"."kind" = 'GROUP' AND "calls"."status" <> 'COMPLETED'`,
    );
  });

  it("stores the invitation snapshot once per call and user with cascading foreign keys", () => {
    const config = getTableConfig(callParticipants);
    expect(config.primaryKeys[0].columns.map((column) => column.name)).toEqual([
      "call_id",
      "user_id",
    ]);
    expect(config.foreignKeys.map((fk) => fk.reference().foreignColumns)).toEqual([
      [calls.id],
      [users.id],
    ]);
    expect(config.foreignKeys.every((fk) => fk.onDelete === "cascade")).toBe(true);
    expect(callParticipants.state.default).toBe("INVITED");
    expect(callParticipants.state.notNull).toBe(true);
    expect(callParticipants.isHost.default).toBe(false);
    expect(callParticipants.isHost.notNull).toBe(true);
    expect(callParticipants.invitedAt.notNull).toBe(true);
    expect(callParticipants.invitedAt.hasDefault).toBe(true);
    for (const column of [
      callParticipants.acceptedAt,
      callParticipants.joinedAt,
      callParticipants.leftAt,
      callParticipants.joinAttemptId,
      callParticipants.reconnectExpiresAt,
    ]) {
      expect(column.notNull).toBe(false);
      expect(column.hasDefault).toBe(false);
    }
    expect(callParticipantStateEnum.enumValues).toEqual([
      "INVITED",
      "ACCEPTED",
      "JOINED",
      "DECLINED",
      "MISSED",
      "RECONNECTING",
      "LEFT",
    ]);
  });

  it("indexes history and roster lookups and uniquely owns hosts and non-null attempts", () => {
    const indexes = getTableConfig(callParticipants).indexes;
    const byName = new Map(indexes.map((index) => [index.config.name, index.config]));
    expect(byName.get("call_participants_user_call_idx")?.columns).toMatchObject([
      { name: "user_id" },
      { name: "call_id" },
    ]);
    expect(byName.get("call_participants_call_state_idx")?.columns).toMatchObject([
      { name: "call_id" },
      { name: "state" },
    ]);
    const host = byName.get("call_one_host")!;
    expect(host.unique).toBe(true);
    expect(host.columns).toMatchObject([{ name: "call_id" }]);
    expect(render(host.where!)).toBe('"call_participants"."is_host" = true');
    const attempt = byName.get("call_participants_join_attempt_uq")!;
    expect(attempt.unique).toBe(true);
    expect(attempt.columns).toMatchObject([{ name: "join_attempt_id" }]);
    expect(render(attempt.where!)).toBe('"call_participants"."join_attempt_id" IS NOT NULL');
  });
});
