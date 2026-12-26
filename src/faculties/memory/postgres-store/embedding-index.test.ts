import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  L2_EMBEDDING_ANN_INDEX_BASE_NAME,
  buildL2EmbeddingAnnIndexConcurrently,
  buildL2EmbeddingAnnIndexCreateStatement,
  l2EmbeddingAnnIndexName,
  nearestMemoriesSql,
} from './embedding-index.js';

describe('L2 embedding ANN index naming (a27w.2 remediation)', () => {
  it('bakes the runtime dimension into the index name', () => {
    expect(l2EmbeddingAnnIndexName(768)).toBe(`${L2_EMBEDDING_ANN_INDEX_BASE_NAME}_d768`);
    expect(l2EmbeddingAnnIndexName(1024)).toBe(`${L2_EMBEDDING_ANN_INDEX_BASE_NAME}_d1024`);
  });

  it('mints a distinct name per dimension so a dimension change cannot collide', () => {
    // The whole point: CREATE INDEX IF NOT EXISTS collides on NAME only, never on
    // the indexed expression. Different dimensions must yield different names.
    expect(l2EmbeddingAnnIndexName(768)).not.toBe(l2EmbeddingAnnIndexName(1024));
  });

  it('rejects a non-positive-integer dimension fail-closed', () => {
    expect(() => l2EmbeddingAnnIndexName(0)).toThrow(/positive integer/);
    expect(() => l2EmbeddingAnnIndexName(-4)).toThrow(/positive integer/);
    expect(() => l2EmbeddingAnnIndexName(3.5)).toThrow(/positive integer/);
  });
});

describe('L2 embedding ANN index build statement', () => {
  it('emits a plain CREATE INDEX by default', () => {
    const statement = buildL2EmbeddingAnnIndexCreateStatement(4);
    expect(statement).toContain('CREATE INDEX IF NOT EXISTS idx_l2_memories_embedding_hnsw_cosine_d4');
    expect(statement).not.toContain('CONCURRENTLY');
    expect(statement).toContain('USING hnsw ((embedding::vector(4)) vector_cosine_ops)');
    expect(statement).toContain('WHERE embedding IS NOT NULL');
    expect(statement).toContain('vector_dims(embedding) = 4');
  });

  it('emits CREATE INDEX CONCURRENTLY when requested (must run outside a txn)', () => {
    const statement = buildL2EmbeddingAnnIndexCreateStatement(8, { concurrent: true });
    expect(statement).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_l2_memories_embedding_hnsw_cosine_d8');
    expect(statement).toContain('::vector(8)');
  });
});

describe('L2 embedding ANN index background build', () => {
  it('reports degraded instead of rejecting when connection acquisition fails', async () => {
    const connectionError = new Error('database unavailable');
    const pool = {
      connect: vi.fn().mockRejectedValue(connectionError),
    } as unknown as Pool;

    await expect(buildL2EmbeddingAnnIndexConcurrently(pool, 4)).resolves.toMatchObject({
      status: 'degraded',
      indexName: `${L2_EMBEDDING_ANN_INDEX_BASE_NAME}_d4`,
      droppedIndexes: [],
      error: connectionError,
    });
  });

  it('reclaims a valid same-name index whose stored predicate predates the dimension clause', async () => {
    const currentName = `${L2_EMBEDDING_ANN_INDEX_BASE_NAME}_d4`;
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_get_indexdef')) {
          return {
            rows: [
              // Valid, correctly named, but built under the OLD predicate — no
              // vector_dims clause. Must be dropped, not kept by IF NOT EXISTS.
              {
                index_name: currentName,
                is_valid: true,
                index_def: `CREATE INDEX ${currentName} ON l2_memories USING hnsw `
                  + '((embedding::vector(4)) vector_cosine_ops) WHERE embedding IS NOT NULL',
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;

    const outcome = await buildL2EmbeddingAnnIndexConcurrently(pool, 4);

    expect(outcome).toMatchObject({ status: 'ready', indexName: currentName });
    expect(outcome.droppedIndexes).toContain(currentName);
    expect(queries.some(q => q.includes(`DROP INDEX CONCURRENTLY IF EXISTS "${currentName}"`))).toBe(true);
    expect(queries.some(q => q.startsWith('CREATE INDEX CONCURRENTLY'))).toBe(true);
  });

  it('keeps a valid same-name index that already carries the dimension predicate', async () => {
    const currentName = `${L2_EMBEDDING_ANN_INDEX_BASE_NAME}_d4`;
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_get_indexdef')) {
          return {
            rows: [
              {
                index_name: currentName,
                is_valid: true,
                index_def: `CREATE INDEX ${currentName} ON l2_memories USING hnsw `
                  + '((embedding::vector(4)) vector_cosine_ops) '
                  + 'WHERE embedding IS NOT NULL AND vector_dims(embedding) = 4',
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;

    const outcome = await buildL2EmbeddingAnnIndexConcurrently(pool, 4);

    expect(outcome).toMatchObject({ status: 'ready', indexName: currentName, droppedIndexes: [] });
    expect(queries.some(q => q.startsWith('DROP INDEX'))).toBe(false);
  });
});

describe('nearestMemoriesSql', () => {
  it('orders by the indexed expression and keeps only the threshold out of the indexed scan', () => {
    const [scan, outside] = nearestMemoriesSql({
      columns: 'memory.id',
      where: 'memory.deleted_at IS NULL OR memory.contact_id = $4',
      embeddingDims: 4,
      embeddingParameter: '$1',
      thresholdParameter: '$2',
      candidatePoolParameter: '$3',
    }).split(') nearest');

    expect(scan).toContain('AND (memory.deleted_at IS NULL OR memory.contact_id = $4)');
    expect(scan).toContain('ORDER BY memory.embedding::vector(4) <=> $1::vector(4) ASC');
    expect(scan).toContain('LIMIT $3');
    expect(scan).not.toContain('$2');
    expect(outside).toContain('similarity >= $2');
  });
});
