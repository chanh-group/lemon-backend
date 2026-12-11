import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import { DirectCallCleanupPgRepository } from "../../../../src/domain/call/direct-cleanup.pg.js";
describe("durable direct cleanup ownership", () => {
  it("claims only DIRECT jobs with a renewable lease and skip-locked concurrency", async () => {
    const f = testDatabase();
    await new DirectCallCleanupPgRepository(f.db).claim("lease");
    expect(f.queries[0]?.sql).toContain("call_kind = 'DIRECT'");
    expect(f.queries[0]?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(f.queries[0]?.params).toContain("lease");
  });
  it("settles only jobs still owned by the lease, without touching group jobs", async () => {
    const f = testDatabase(),
      repo = new DirectCallCleanupPgRepository(f.db);
    await repo.settle("lease", ["completed"], ["failed"]);
    expect(f.queries).toHaveLength(2);
    for (const q of f.queries) {
      expect(q.sql).toContain('"call_cleanup_jobs"."lease_token"');
      expect(q.params).toContain("DIRECT");
      expect(q.params).toContain("lease");
    }
    await repo.settle("lease", [], []);
    expect(f.queries).toHaveLength(2);
  });
});
