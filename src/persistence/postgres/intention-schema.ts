import type { Pool } from 'pg';
import { ensurePostgresSchema } from '../postgres.js';
import { POSTGRES_INTENTION_MIGRATIONS } from './migrations.js';
import { physicalPostgresPool } from './pool-owner.js';

const chainByPool = new WeakMap<Pool, Promise<void>>();

/**
 * Several stores keep their tables in this one chain, and each must find them
 * when it is opened alone. Those that share a physical pool share the schema
 * too, so the first of them runs the chain and the others wait for that run.
 */
export function ensureIntentionSchema(pool: Pool): Promise<void> {
  const physicalPool = physicalPostgresPool(pool);
  const known = chainByPool.get(physicalPool);
  if (known) return known;
  const chain = ensurePostgresSchema(pool, POSTGRES_INTENTION_MIGRATIONS);
  chainByPool.set(physicalPool, chain);
  // A failed run proves nothing: the next store tries again.
  chain.catch(() => chainByPool.delete(physicalPool));
  return chain;
}
