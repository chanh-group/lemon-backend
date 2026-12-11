import { vi } from "vitest";
import type { RelationshipPgRepository } from "../../../../src/domain/friend/relationship.pg.js";
import { relationshipSnapshot } from "../../../../src/domain/friend/policy.js";
import type { DirectCallAccessPgRepository } from "../../../../src/domain/call/access.pg.js";

/** I/O boundary for domain unit tests; integration tests use the actual repository. */
export function relationshipRepositoryFixture(): RelationshipPgRepository {
  return {
    enrich: vi.fn(async <T>(_actor: string, rows: readonly T[]) => [...rows]),
    snapshot: vi.fn(async (actor: string, peer: string) =>
      relationshipSnapshot(actor, {
        userId: peer,
        available: true,
        blockedByPeer: false,
        friendship: { status: "ACCEPTED", requesterId: actor },
      }),
    ),
  } as unknown as RelationshipPgRepository;
}
export function directAccessFixture(): DirectCallAccessPgRepository {
  return {
    authorizeToken: vi.fn(async <T>(_actor: string, _call: string, sign: () => Promise<T>) =>
      sign(),
    ),
  } as unknown as DirectCallAccessPgRepository;
}
