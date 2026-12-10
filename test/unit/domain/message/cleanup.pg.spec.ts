import { describe, expect, it } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import * as cleanup from "../../../../src/domain/message/cleanup.pg.js";

describe("message object cleanup queries", () => {
  it("skips empty candidates and binds each deduplicated object key", async () => {
    const { db, queries } = testDatabase();
    await cleanup.queueCleanupCandidates(db, "bucket", []);
    expect(queries).toEqual([]);
    const key = "key'); DROP TABLE messages;--";
    await cleanup.queueCleanupCandidates(db, "bucket", [key, key]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.params.filter((value) => value === key)).toHaveLength(1);
    expect(queries[0]!.sql).not.toContain(key);
    expect(queries[0]!.sql).toContain("on conflict do nothing");
  });

  it("claims bounded jobs with skip-locked leases and preserves returned metadata", async () => {
    const { db, rows, queries } = testDatabase();
    const job = { id: "job", status: "PROCESSING", attempts: 2 };
    rows.push([job]);
    expect(await cleanup.claimCleanupJobs(db, 7)).toEqual([job]);
    expect(queries[0]!.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(queries[0]!.sql).toContain("lease_until < now()");
    expect(queries[0]!.sql).toContain("attempts = attempts + 1");
    expect(queries[0]!.params).toContain(7);
  });

  it("detects live references without loading whole attachments", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["attachment"]]);
    expect(await cleanup.hasLiveObjectReference(db, "bucket", "key")).toBe(true);
    expect(await cleanup.hasLiveObjectReference(db, "bucket", "gone")).toBe(false);
    expect(queries[0]!.params).toEqual(["bucket", "key", 1]);
    expect(queries[0]!.sql).toContain('"deleted_at" is null');
    expect(queries[0]!.sql).not.toContain('"checksum"');
  });

  it("guards completion, deferral and retry updates by processing state", async () => {
    const { db, queries } = testDatabase();
    await cleanup.finishCleanupJob(db, "job");
    await cleanup.deferCleanupJob(db, "job");
    const reason = "sensitive'".repeat(30);
    await cleanup.failCleanupJob(db, "job", reason);
    expect(queries.every(({ params }) => params.includes("PROCESSING"))).toBe(true);
    expect(queries[0]!.params).toContain("COMPLETE");
    expect(queries[1]!.params).toContain("OBJECT_STILL_REFERENCED");
    expect(queries[1]!.params).toContain(0);
    expect(queries[2]!.params).toContain(reason.slice(0, 100));
    expect(queries[2]!.sql).toContain("power(2");
    expect(queries[2]!.sql).not.toContain(reason);
  });

  it("maps health defaults and numeric shared attachment sizes", async () => {
    const { db, rows, queries } = testDatabase();
    expect(await cleanup.cleanupJobHealth(db)).toEqual({ pending: 0, failed: 0, exhausted: 0 });
    rows.push([{ pending: 3, failed: 1, exhausted: 1 }]);
    expect(await cleanup.cleanupJobHealth(db)).toEqual({ pending: 3, failed: 1, exhausted: 1 });
    rows.push([{ id: "a", sizeBytes: "1234", objectKey: "key" }]);
    expect(await cleanup.findSharedAttachmentReferences(db, 5)).toEqual([
      { id: "a", sizeBytes: 1234, objectKey: "key" },
    ]);
    expect(queries.at(-1)!.sql).not.toContain("candidate.*");
    expect(queries.at(-1)!.params).toEqual([5]);
  });

  it("replaces only a live shared key in its original transaction", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["PENDING", "ORPHAN"]], [{ id: "a" }]);
    expect(
      await cleanup.replaceSharedAttachmentKey(db, "a", "bucket", "source", "destination"),
    ).toBe(true);
    expect(queries[0]!.sql).toBe("begin");
    expect(queries[1]!.sql).toContain("for update");
    expect(queries[2]!.params).toEqual(["destination", "a", "bucket", "source"]);
    expect(queries.at(-1)!.sql).toBe("commit");
  });

  it("keeps missing references unchanged and rolls back a processing cleanup conflict", async () => {
    const { db, rows, queries } = testDatabase();
    rows.push([["PENDING", "ORPHAN"]]);
    expect(await cleanup.replaceSharedAttachmentKey(db, "a", "bucket", "old", "new")).toBe(false);
    rows.push([["PROCESSING", "ORPHAN"]]);
    await expect(
      cleanup.replaceSharedAttachmentKey(db, "a", "bucket", "old", "new"),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(queries.at(-1)!.sql).toBe("rollback");
  });

  it("propagates transport failures to the worker", async () => {
    const { db, query } = testDatabase();
    const failure = new Error("database unavailable");
    query.mockRejectedValueOnce(failure);
    await expect(cleanup.claimCleanupJobs(db, 1)).rejects.toMatchObject({ cause: failure });
  });
});
