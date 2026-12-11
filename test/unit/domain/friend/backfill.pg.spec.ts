import { expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import { backfillUserBlocks } from "../../../../src/domain/friend/backfill.pg.js";
it("backfills under table locks and only deletes a legacy direction already preserved", async () => {
  const f = testDatabase();
  await expect(backfillUserBlocks(f.db)).resolves.toEqual({ inserted: 0, converted: 0 });
  const queries = f.queries.map((q) => q.sql);
  expect(queries[0]).toBe("begin");
  expect(queries[1]).toContain("LOCK TABLE friendships, user_blocks");
  expect(queries[2]).toContain("requester_id, addressee_id");
  expect(queries[2]).toContain("ON CONFLICT (blocker_id, blocked_id) DO NOTHING");
  expect(queries[3]).toContain("b.blocker_id = f.requester_id AND b.blocked_id = f.addressee_id");
  expect(queries.at(-1)).toBe("commit");
});
