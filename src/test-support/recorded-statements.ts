import type { Pool } from 'pg';

/**
 * Every statement sent over this pool, in order, inside transactions too. A
 * guard against one statement per item compares the count for a small set with
 * the count for a large one.
 *
 * Attach it before the pool's first query: the pool binds a client's `query`
 * the first time it hands that client out.
 */
export function recordStatements(pool: Pool): string[] {
  const statements: string[] = [];
  pool.on('connect', (client) => {
    const send = client.query.bind(client) as (...args: unknown[]) => unknown;
    const record = (...args: unknown[]): unknown => {
      const [statement] = args as [string | { readonly text: string }];
      statements.push(typeof statement === 'string' ? statement : statement.text);
      return send(...args);
    };
    client.query = record as typeof client.query;
  });
  return statements;
}
