import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";

/** Run with old writers drained. Existing directional blocks always win on replay. */
export async function backfillUserBlocks(
  db: DrizzleDb,
): Promise<{ inserted: number; converted: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE friendships, user_blocks IN SHARE ROW EXCLUSIVE MODE`);
    const inserted = await tx.execute(sql`
      INSERT INTO user_blocks (id, blocker_id, blocked_id, created_at)
      SELECT id, requester_id, addressee_id, COALESCE(responded_at, updated_at, created_at)
      FROM friendships WHERE status = 'BLOCKED'
      ON CONFLICT (blocker_id, blocked_id) DO NOTHING RETURNING id
    `);
    const converted = await tx.execute(sql`
      DELETE FROM friendships f WHERE f.status = 'BLOCKED'
        AND EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = f.requester_id AND b.blocked_id = f.addressee_id)
      RETURNING f.id
    `);
    return { inserted: inserted.rowCount ?? 0, converted: converted.rowCount ?? 0 };
  });
}
