import type { EventEmitter } from 'node:events';
import type { Pool } from 'pg';

/**
 * Counts the rows the database sends to this process over the pool. A guard
 * against reading a whole table compares the count for a small table with the
 * count for a large one. Attach it before the pool's first query.
 */
export function countReceivedRows(pool: Pool): () => number {
  let rows = 0;
  pool.on('connect', (client) => {
    const { connection } = client as unknown as { connection: EventEmitter };
    connection.on('dataRow', () => {
      rows += 1;
    });
  });
  return () => rows;
}
