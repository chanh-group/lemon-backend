import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import { lockContactPair, readRelationships } from "../../../../src/domain/friend/policy.pg.js";
describe("transaction contact policy", () => {
  it("takes the same advisory key in both directions", async () => {
    const f = testDatabase();
    await lockContactPair(f.db as never, "b", "a");
    await lockContactPair(f.db as never, "a", "b");
    expect(f.queries[0]!.params).toEqual(f.queries[1]!.params);
  });
  it("batches unique targets once and fails closed for absent users", async () => {
    const f = testDatabase();
    const result = await readRelationships(f.db, "actor", ["a", "b", "a"]);
    expect(f.queries).toHaveLength(1);
    expect(result.size).toBe(2);
    expect(result.get("a")).toMatchObject({
      state: "UNAVAILABLE",
      permissions: { sendMessage: false, issueCallToken: false },
    });
    await readRelationships(f.db, "actor", []);
    expect(f.queries).toHaveLength(1);
  });
});
