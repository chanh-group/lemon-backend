import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import { RelationshipPgRepository } from "../../../../src/domain/friend/relationship.pg.js";
describe("relationship repository boundaries", () => {
  it("enriches direct peers in one batch while leaving group rows free of personal policy", async () => {
    const f = testDatabase(),
      repo = new RelationshipPgRepository(f.db);
    const rows = await repo.enrich(
      "actor",
      [{ id: "direct", peer: "a" }, { id: "group" }, { id: "another", peer: "a" }],
      (row) => row.peer,
    );
    expect(f.queries).toHaveLength(1);
    expect(rows[0]?.relationship?.state).toBe("UNAVAILABLE");
    expect(rows[1]).not.toHaveProperty("relationship");
    expect(rows[2]?.relationship).toEqual(rows[0]?.relationship);
  });
  it("rejects corrupt and non-canonical cursors without querying PostgreSQL", async () => {
    const f = testDatabase(),
      repo = new RelationshipPgRepository(f.db);
    for (const cursor of ["not-json", "e30", "e30="])
      await expect(repo.listBlocked("actor", cursor, 20)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    expect(f.queries).toHaveLength(0);
  });
  it("rejects self mutations without opening a transaction", async () => {
    const f = testDatabase(),
      repo = new RelationshipPgRepository(f.db);
    await expect(repo.block("actor", "actor")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(repo.unblock("actor", "actor", "id")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(f.queries).toHaveLength(0);
  });
});
