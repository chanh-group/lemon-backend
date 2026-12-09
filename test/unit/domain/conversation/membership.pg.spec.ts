import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import {
  getGroupMembership,
  isParticipant,
  getParticipantUserIds,
  getActiveConversationIds,
} from "../../../../src/domain/conversation/membership.pg.js";

describe("conversation membership reads", () => {
  it("maps the role and boundary without reading a whole participant", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["ADMIN", "boundary-id"]]);
    expect(await getGroupMembership(db, "conversation", "viewer")).toEqual({
      role: "ADMIN",
      historyBoundaryMessageId: "boundary-id",
    });
    expect(queries[0]!.params).toEqual(["conversation", "viewer", 1]);
    expect(queries[0]!.sql).toContain('"left_at" is null');
    expect(queries[0]!.sql).not.toContain('"joined_at"');
    expect(await getGroupMembership(db, "missing", "viewer")).toBeNull();
  });

  it("keeps existence separate from membership data and maps missing to false", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["conversation"]]);
    expect(await isParticipant(db, "conversation", "viewer")).toBe(true);
    expect(await isParticipant(db, "conversation", "outsider")).toBe(false);
    expect(queries.every(({ sql }) => sql.includes('"left_at" is null'))).toBe(true);
  });

  it("returns active participant and conversation IDs, including empty results", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["u1"], ["u2"]], [["c1"]]);
    expect(await getParticipantUserIds(db, "c1")).toEqual(["u1", "u2"]);
    expect(await getActiveConversationIds(db, "u1")).toEqual(["c1"]);
    expect(await getParticipantUserIds(db, "empty")).toEqual([]);
    expect(await getActiveConversationIds(db, "missing")).toEqual([]);
    expect(queries[0]!.params).toEqual(["c1"]);
    expect(queries[1]!.params).toEqual(["u1"]);
  });

  it("propagates infrastructure errors instead of returning not-participant", async () => {
    const { db, query } = testDatabase();
    const failure = new Error("transport down");
    query.mockRejectedValueOnce(failure);
    await expect(isParticipant(db, "c", "u")).rejects.toMatchObject({ cause: failure });
  });
});
