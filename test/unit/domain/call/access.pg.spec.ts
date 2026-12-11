import { describe, expect, it, vi } from "vitest";
import { testDatabase } from "../../helpers/pg.js";
import { DirectCallAccessPgRepository } from "../../../../src/domain/call/access.pg.js";
describe("direct media credentials", () => {
  it("never invokes signing for an unknown call", async () => {
    const f = testDatabase(),
      sign = vi.fn();
    await expect(
      new DirectCallAccessPgRepository(f.db).authorizeToken("actor", "call", sign),
    ).rejects.toMatchObject({ code: "CALL_NOT_FOUND" });
    expect(sign).not.toHaveBeenCalled();
    expect(f.queries.at(-1)?.sql).toBe("rollback");
  });
  it("rejects an unrelated identity before acquiring pair locks or signing", async () => {
    const f = testDatabase(),
      sign = vi.fn();
    f.rows.push([["actor", "peer", "conversation"]]);
    await expect(
      new DirectCallAccessPgRepository(f.db).authorizeToken("outsider", "call", sign),
    ).rejects.toMatchObject({ code: "CALL_UNAUTHORIZED_PARTICIPANT" });
    expect(sign).not.toHaveBeenCalled();
    expect(f.queries.some((q) => q.sql.includes("pg_advisory"))).toBe(false);
  });
});
