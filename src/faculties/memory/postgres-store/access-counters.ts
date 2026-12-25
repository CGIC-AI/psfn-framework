import type { MemoryAccess, MemorySubjectAuthorizedAccess } from '../memory-store-port.js';
import { parseMemorySubjectQueryAuthorization } from '../../../shared/contracts/memory-subject.js';
import type { PostgresMemoryStoreCollaboratorContext } from './collaborator-context.js';
import {
  buildMemorySubjectAuthorizationPredicate,
  type MemorySubjectAuthorizationPredicate,
} from './subject-policy.js';

/**
 * Access counters of recalled memories. They are neither subject evidence nor
 * indexed, so one plain statement per search raises them: no row has to be read
 * back, re-classified or written with its embedding.
 */
export class PostgresMemoryAccessCounters {
  constructor(
    private readonly ctx: Pick<
      PostgresMemoryStoreCollaboratorContext,
      | 'hasActiveTransaction'
      | 'markSalienceMaintenanceChanged'
      | 'persist'
      | 'queryWrite'
    >,
  ) {}

  async recordMemoryAccess(access: MemoryAccess): Promise<number> {
    return await this.count(access);
  }

  async recordAuthorizedMemoryAccess(input: MemorySubjectAuthorizedAccess): Promise<number> {
    const authorization = parseMemorySubjectQueryAuthorization(input.authorization);
    if (authorization.action !== 'bulk_mutation' && authorization.action !== 'update') {
      throw new Error('Memory subject authorization action does not permit mutation');
    }
    return await this.count(input, buildMemorySubjectAuthorizationPredicate(authorization, {
      memoryAlias: 'memory',
      firstParameter: 3,
    }));
  }

  private async count(
    { memoryIds, accessedAt }: MemoryAccess,
    predicate?: MemorySubjectAuthorizationPredicate,
  ): Promise<number> {
    if (memoryIds.length === 0) return 0;
    // SKIP LOCKED, because the next search waits for this write and a contact
    // merge can hold these rows for seconds: a memory that another transaction
    // is changing stays uncounted. NO KEY, because a foreign key that only
    // refers to a memory is no reason to skip it. GREATEST, because an access
    // may be written after a later one or after the decay run that followed it.
    const update = async (): Promise<number> => (await this.ctx.queryWrite<{ id: string }>(`
      WITH accessed AS (
        SELECT memory.id
        FROM l2_memories memory
        WHERE memory.id = ANY($1::text[])
          AND memory.superseded_by IS NULL
          AND memory.deleted_at IS NULL
          ${predicate ? `AND ${predicate.sql}` : ''}
        FOR NO KEY UPDATE SKIP LOCKED
      )
      UPDATE l2_memories AS memory
      SET access_count = memory.access_count + 1,
          last_accessed = GREATEST(memory.last_accessed, $2::bigint),
          salience_decay_anchor_at = GREATEST(memory.salience_decay_anchor_at, $2::bigint)
      FROM accessed
      WHERE memory.id = accessed.id
      RETURNING memory.id
    `, [memoryIds, accessedAt, ...(predicate?.values ?? [])])).length;
    // Queued behind the store's own writes, because an open one would hide its
    // memories from this statement.
    const counted = this.ctx.hasActiveTransaction()
      ? await update()
      : await this.ctx.persist(update);
    if (counted > 0) this.ctx.markSalienceMaintenanceChanged();
    return counted;
  }
}
