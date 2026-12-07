import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../../configs/database.js";
import { MESSAGE_SYNC_RETENTION } from "./constants.js";
import { messageSyncChanges, messageSyncHeads } from "./schema.js";

type DbTx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

type TimelineChange = { id: string } & (
  | { kind: "created" | "updated"; viewerId?: never }
  | { kind: "hidden"; viewerId: string }
);

export async function appendCreatedTimelineMessages(
  tx: DbTx,
  messages: Array<{ conversationId: string; id: string }>,
): Promise<void> {
  const byConversation = new Map<string, TimelineChange[]>();
  for (const { conversationId, id } of messages) {
    const entries = byConversation.get(conversationId) ?? [];
    entries.push({ id, kind: "created" });
    byConversation.set(conversationId, entries);
  }
  for (const [conversationId, entries] of [...byConversation].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    await appendTimelineChanges(tx, conversationId, entries);
  }
}

interface SyncScope {
  conversationId: string;
  viewerId: string;
  joinGeneration: bigint;
  revision: string;
}

function cursorPrefix({ conversationId, viewerId, joinGeneration }: SyncScope): string {
  return `${conversationId}.${viewerId}.${joinGeneration}.`;
}

export function snapshotSyncCursor(scope: SyncScope): string {
  return `${cursorPrefix(scope)}${scope.revision}`;
}

export function messageSyncRevision(conversationId: string) {
  return sql<string>`coalesce((SELECT revision FROM ${messageSyncHeads}
    WHERE conversation_id = ${conversationId}::uuid), 0)::text`;
}

export async function appendTimelineChanges(
  tx: DbTx,
  conversationId: string,
  changes: TimelineChange[],
): Promise<void> {
  if (changes.length === 0) return;
  const values = sql.join(
    changes.map(
      (change, index) =>
        sql`(${index + 1}::bigint, ${change.id}::uuid, ${change.kind}::text, ${change.viewerId ?? null}::uuid)`,
    ),
    sql`, `,
  );

  // The head row serializes revision allocation until commit. A free-running
  // sequence could let readers advance past a lower revision still in flight.
  await tx.execute(sql`
    WITH head AS (
      INSERT INTO ${messageSyncHeads} (conversation_id, revision)
      VALUES (${conversationId}::uuid, ${changes.length}::bigint)
      ON CONFLICT (conversation_id) DO UPDATE
        SET revision = ${messageSyncHeads}.revision + EXCLUDED.revision
      RETURNING revision
    ), appended AS (
      INSERT INTO ${messageSyncChanges} (conversation_id, revision, message_id, kind, viewer_id)
      SELECT ${conversationId}::uuid, head.revision - ${changes.length}::bigint + change.ordinal,
        change.id, change.kind, change.viewer_id
      FROM head CROSS JOIN (VALUES ${values}) change(ordinal, id, kind, viewer_id)
    )
    DELETE FROM ${messageSyncChanges} USING head
    WHERE ${messageSyncChanges.conversationId} = ${conversationId}::uuid
      AND ${messageSyncChanges.revision} <= head.revision - ${MESSAGE_SYNC_RETENTION}::bigint
  `);
}

export async function readTimelineChangePage(
  tx: DbTx,
  scope: SyncScope,
  cursor: string,
  limit: number,
) {
  const prefix = cursorPrefix(scope);
  const from = cursor.slice(prefix.length);
  if (!cursor.startsWith(prefix) || !/^\d{1,19}$/.test(from)) return null;
  const revision = BigInt(from);
  const head = BigInt(scope.revision);
  if (revision > head || head - revision > MESSAGE_SYNC_RETENTION) return null;

  const { rows } = await tx.execute<{
    revision: string;
    message_id: string;
    kind: TimelineChange["kind"];
  }>(sql`
    SELECT revision::text, message_id, kind FROM ${messageSyncChanges}
    WHERE conversation_id = ${scope.conversationId}::uuid
      AND ${messageSyncChanges.revision} > ${from}::bigint
      AND (viewer_id IS NULL OR viewer_id = ${scope.viewerId}::uuid)
    ORDER BY ${messageSyncChanges.revision}
    LIMIT ${limit + 1}
  `);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    hasMore,
    syncCursor: `${prefix}${hasMore ? page[page.length - 1]!.revision : scope.revision}`,
    ids: [...new Set(page.filter((row) => row.kind !== "hidden").map((row) => row.message_id))],
    createdIds: [
      ...new Set(page.filter((row) => row.kind === "created").map((row) => row.message_id)),
    ],
    removedIds: [
      ...new Set(page.filter((row) => row.kind === "hidden").map((row) => row.message_id)),
    ],
  };
}
