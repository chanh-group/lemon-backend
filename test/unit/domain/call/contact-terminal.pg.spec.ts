import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import {
  terminateBlockedDirectCalls,
  writeDirectCallMarkers,
  lockStaleDirectCallTargets,
} from "../../../../src/domain/call/contact-terminal.pg.js";
describe("direct terminal scope", () => {
  it("never selects group calls or terminal calls for block cleanup", async () => {
    const f = testDatabase();
    expect(await terminateBlockedDirectCalls(f.db as never, "actor", "peer")).toEqual([]);
    expect(f.queries).toHaveLength(1);
    expect(f.queries[0]?.params).toEqual([
      "DIRECT",
      "INITIATED",
      "RINGING",
      "ACCEPTED",
      "actor",
      "peer",
      "peer",
      "actor",
    ]);
    await writeDirectCallMarkers(f.db as never, []);
    expect(f.queries).toHaveLength(1);
  });
  it("bounds stale candidates and does not take unrelated locks for an empty batch", async () => {
    const f = testDatabase();
    expect(await lockStaleDirectCallTargets(f.db as never, new Date(), new Date())).toEqual([]);
    expect(f.queries).toHaveLength(1);
    expect(f.queries[0]?.sql).toContain("limit");
    expect(f.queries[0]?.params).toContain("DIRECT");
  });
});
