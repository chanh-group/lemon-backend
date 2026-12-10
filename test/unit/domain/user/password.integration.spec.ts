import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { UserPgRepository } from "../../../../src/domain/user/pg.js";
import type { DrizzleDb } from "../../../../src/configs/database.js";

const url = process.env.AUTH_TEST_DATABASE_URL;

describe.skipIf(!url)("password transaction with PostgreSQL", () => {
  it("rolls back password and version when session deletion fails, then revokes atomically", async () => {
    const client = new Client({ connectionString: url });
    await client.connect();
    const schema = `auth_test_${randomUUID().replaceAll("-", "")}`;
    const user = randomUUID();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      await client.query(
        "CREATE TABLE users (id uuid PRIMARY KEY, password_hash text, auth_version bigint NOT NULL DEFAULT 0, updated_at timestamptz DEFAULT now(), deleted_at timestamptz)",
      );
      await client.query(
        "CREATE TABLE auth_sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL)",
      );
      await client.query("INSERT INTO users (id, password_hash) VALUES ($1, 'old')", [user]);
      await client.query("INSERT INTO auth_sessions VALUES ($1, $2, now() + interval '1 day')", [
        randomUUID(),
        user,
      ]);
      const repo = new UserPgRepository(drizzle(client) as DrizzleDb);
      await client.query(
        "CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$",
      );
      await client.query(
        "CREATE TRIGGER block_delete BEFORE DELETE ON auth_sessions FOR EACH ROW EXECUTE FUNCTION fail_delete()",
      );
      await expect(repo.updatePasswordHash(user, "new", "old")).rejects.toMatchObject({
        cause: { message: "blocked", code: "P0001" },
      });
      expect(
        (await client.query("SELECT password_hash, auth_version FROM users WHERE id = $1", [user]))
          .rows[0],
      ).toEqual({ password_hash: "old", auth_version: "0" });
      expect((await client.query("SELECT count(*) FROM auth_sessions")).rows[0].count).toBe("1");
      await client.query("DROP TRIGGER block_delete ON auth_sessions");
      expect(await repo.updatePasswordHash(user, "new", "old")).toBe(true);
      expect(await repo.updatePasswordHash(user, "another", "old")).toBe(false);
      expect(
        (await client.query("SELECT password_hash, auth_version FROM users WHERE id = $1", [user]))
          .rows[0],
      ).toEqual({ password_hash: "new", auth_version: "1" });
      expect((await client.query("SELECT count(*) FROM auth_sessions")).rows[0].count).toBe("0");
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});
