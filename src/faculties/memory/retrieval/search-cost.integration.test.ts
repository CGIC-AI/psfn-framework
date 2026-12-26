// What one memory search asks of real Postgres: the same statements for few and
// for many memories, two connections at most, and no look at the memories that
// a short list leaves out.
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresContactStore } from '../../../core/contacts/postgres-adapter.js';
import { createDmConversationScope, createGroupConversationScope } from '../../../core/session/conversation-scope.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { PostgresEpisodicStore } from '../episodic/postgres-store.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import { MemoryRetriever } from '../retrieval.js';
import { createSubjectAuthorizedMemoryStore } from '../subject-authorized-store.js';

const DIMS = 4;
const CONNECTIONS = 8;
const CHANNEL = 'api:harbour';
const NEWEST = 1_700_000_000_000;
const QUESTION = 'which lantern does the lighthouse keeper like best in the harbour';

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
});

afterAll(async () => {
  await harness?.stop();
});

async function withDatabase(max: number, handler: (pool: Pool, databaseUrl: string) => Promise<void>): Promise<void> {
  if (!harness) throw new Error('Postgres integration harness is not available');
  const { databaseUrl } = await harness.createDatabase();
  const pool = createPostgresPool(databaseUrl, {
    applicationName: 'psfn-memory-search-cost-integration',
    allowExitOnIdle: true,
    max,
  });
  try {
    await handler(pool, databaseUrl);
  } finally {
    await pool.end();
  }
}

/**
 * Memories with these people in turn, `memory-1` the newest, all of them also
 * about the first one. Only every tenth is about somebody else, so the first
 * one may not read it.
 */
async function remember(pool: Pool, contactIds: readonly string[], count: number): Promise<MemoryStorePort> {
  await createPostgresMemoryStoreFromPool(pool, DIMS, { subjectBackfill: false, awaitAnnIndexBuild: true });
  await pool.query(`
    INSERT INTO l2_memories (
      id, text, type, importance, confidence, emotional_valence, salience, source_ref, source_type,
      contact_id, provenance_json, extracted_at, last_accessed, access_count, sensitivity, embedding
    )
    SELECT 'memory-' || g, 'The lighthouse keeper prefers lantern ' || g || ' in the harbour',
      CASE WHEN g % 3 = 0 THEN 'emotional' ELSE 'semantic' END, 0.8, 0.9, 0, 0.8, 'seed:harbour', 'unknown',
      person.id, jsonb_build_object('channelId', $4::text, 'subjectContactIds', CASE WHEN g % 10 = 0
        THEN jsonb_build_array('somebody-else') ELSE jsonb_build_array(($2::text[])[1], person.id) END),
      $3::bigint - g, $3::bigint - g, 0, 'public', '[1,0,0,0]'::vector
    FROM generate_series(1, $1::integer) g,
      LATERAL (SELECT ($2::text[])[1 + g % cardinality($2::text[])] AS id) person
  `, [count, contactIds, NEWEST, CHANNEL]);
  // Opening the store classifies the subjects of what was inserted.
  const store = await createPostgresMemoryStoreFromPool(pool, DIMS, { awaitAnnIndexBuild: true });
  await pool.query('VACUUM ANALYZE');
  return store;
}

describe('one memory search on real Postgres', () => {
  it.each([
    ['a private chat', ['Mira'], ['Mira looks after the lighthouse.', 'prefers lantern']],
    ['a room', ['Mira', 'Ines', 'Noor', 'Theo'], ['Ines [', 'Noor [', 'Theo [']],
  ])('sends the same statements for few and for many memories in %s, over two connections at most', async (_place, names, texts) => {
    const search = async (memoryCount: number): Promise<{ statements: string[]; connections: number }> => {
      let sent: string[] = [];
      let connections = 0;
      await withDatabase(CONNECTIONS, async (pool, databaseUrl) => {
        const statements = recordStatements(pool);
        const contacts = await createPostgresContactStore(databaseUrl, undefined, { pool });
        const contactIds: string[] = [];
        for (const displayName of names) contactIds.push((await contacts.upsert({ displayName, trustLevel: 'trusted' })).id);
        const contactId = contactIds[0]!;
        const isDirectMessage = names.length === 1;
        const store = await remember(pool, contactIds, memoryCount);
        await store.upsertRecentContactShape({
          schemaVersion: 1,
          contactId,
          summary: 'Mira looks after the lighthouse.',
          sourceMemoryIds: ['memory-1', 'memory-2', 'memory-3', 'memory-4', 'memory-5'],
          confidenceScore: 0.9,
          noveltyScore: 0.4,
          updatedAt: Date.now(),
          freshUntil: Date.now() + 3_600_000,
        });
        const retriever = new MemoryRetriever(
          store,
          {
            dims: DIMS,
            embed: async () => new Float32Array([1, 0, 0, 0]),
            embedBatch: async () => [],
          },
          { retrievalThreshold: 0.1, telemetryEnabled: false },
          undefined,
          contacts,
          null,
          new PostgresEpisodicStore(pool),
          null,
          true,
        );

        // All connections are open already: one that still had to be made would come too late to count.
        const open = await Promise.all(Array.from({ length: CONNECTIONS }, async () => await pool.connect()));
        for (const client of open) client.release();
        let inUse = 0;
        pool.on('acquire', () => {
          inUse += 1;
          connections = Math.max(connections, inUse);
        });
        pool.on('release', () => {
          inUse -= 1;
        });
        const before = statements.length;
        const found = await retriever.refreshActiveMemoryContext({
          contextText: QUESTION,
          channelId: CHANNEL,
          sessionChannelId: CHANNEL,
          trustLevel: 'trusted',
          channelMeta: { isDirectMessage, privacyLevel: isDirectMessage ? 'private_dm' : 'invite_only' },
          canonicalContactId: contactId,
          conversationScope: isDirectMessage
            ? createDmConversationScope({ channelId: CHANNEL, contact: { contactId } })
            : createGroupConversationScope({
              channelId: CHANNEL,
              recentSpeakers: contactIds.map((authorId, index) => ({ authorId, name: names[index]! })),
            }),
        });
        expect(found?.refreshStatus).toBe('ready');
        for (const text of texts) expect(found?.contextBlock).toContain(text);
        sent = statements.slice(before).map(statement => statement.replace(/\s+/g, ' ').trim()).sort();
      });
      return { statements: sent, connections };
    };

    const few = await search(80);
    const many = await search(600);
    expect(many.statements).toEqual(few.statements);
    expect([few.connections, many.connections]).toEqual([2, 2]);
  });

  it('reads the newest memories with a person without checking the older ones', async () => {
    // One connection, because a backend reports only its own reads.
    await withDatabase(1, async (pool) => {
      const store = await remember(pool, ['contact-mira'], 1_000);
      const authorized = createSubjectAuthorizedMemoryStore(store, { viewerContactId: 'contact-mira' });
      const checked = async (): Promise<number> => {
        await pool.query('SELECT pg_stat_force_next_flush()');
        const { rows } = await pool.query<{ checked: string }>(`
          SELECT idx_tup_fetch + seq_tup_read AS checked FROM pg_stat_user_tables
          WHERE relname = 'l2_memory_subject_classifications'
        `);
        return Number(rows[0]?.checked);
      };

      const before = await checked();
      const newest = await authorized.getMemoriesByContact('contact-mira', 24);
      const readable = Array.from({ length: 1_000 }, (_, index) => index + 1).filter(number => number % 10 !== 0);
      expect(newest.map(memory => memory.id)).toEqual(readable.slice(0, 24).map(number => `memory-${number}`));
      // The twenty-four, and the two among them that are about somebody else.
      expect(await checked() - before).toBe(26);
    });
  });
});
