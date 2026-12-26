// Former whole-corpus L2 callers against real Postgres (psfn-framework-dnaqt):
// keyset page scans cover the entire active corpus (including through the
// subject-authorized proxy, whose list selector returns one page), and the
// proactive-recall fallback is a bounded SQL slice equal to the former
// whole-corpus sort.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { buildApiHealthChecks } from '../../../app/agent/api-surface.js';
import { createPostgresContactStore } from '../../../core/contacts/postgres-adapter/factory.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import { MEMORY_SUBJECT_CLASSIFIER_VERSION } from '../../../shared/contracts/memory-subject.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import { createSubjectAuthorizedMemoryStore } from '../subject-authorized-store.js';
import { activeMemoryPages, collectActiveMemories } from '../active-memory-scan.js';
import { collectProactiveRecallCandidates } from '../retrieval/social-context.js';
import { isInternalMemoryArtifact } from '../internal-artifacts.js';
import {
  SocialGraphBuilderWorker,
  createSocialGraphBuilderMemoryReader,
} from '../social-graph/graph-builder-worker.js';
import {
  createEmptySocialGraphBuilderWatermark,
  createFileSocialGraphProposalStore,
} from '../social-graph/proposals.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import type { PurrMemory } from '../types.js';
import { ANN_MIN_CANDIDATES, l2EmbeddingAnnIndexName } from './embedding-index.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const EMBEDDING = new Float32Array([0.9, 0.1, 0.1, 0.1]);
const VIEWER = 'contact-a';
const RECALL_SLICE = 24;

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

async function withPool<T>(handler: (pool: Pool) => Promise<T>, max: number = 4): Promise<T> {
  if (!harness) throw new Error('Postgres integration harness is not available');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'psfn-memory-whole-corpus-integration',
    allowExitOnIdle: true,
    max,
  });
  try {
    return await handler(pool);
  } finally {
    await pool.end();
  }
}

function makeMemory(id: string, overrides: Partial<PurrMemory> = {}): PurrMemory {
  return {
    id,
    text: `whole corpus memory ${id}`,
    type: 'semantic',
    importance: 0.6,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.4,
    sourceRef: `channel-a:${id}`,
    extractedAt: 1_700_000_000_000,
    lastAccessed: 1_700_000_000_000,
    accessCount: 0,
    tags: ['whole-corpus'],
    sensitivity: 'personal',
    consentFlags: {},
    provenance: { subjectContactId: VIEWER },
    ...overrides,
  };
}

/**
 * 90 viewer-owned active memories (duplicate extractedAt pairs exercise the id
 * tie-break), 5 memories about another contact, 1 superseded and 1 deleted.
 * Two of every seven viewer memories are internal artifacts (source-ref prefix
 * or a mixed-case tag); lastAccessed repeats so its ordering ties are exercised.
 */
function corpus(): PurrMemory[] {
  const memories: PurrMemory[] = [];
  for (let index = 0; index < 90; index += 1) {
    const artifact = index % 7 === 3
      ? { sourceRef: `Source:Context_Feedback|turn-${index}` }
      : index % 7 === 5 ? { tags: ['Context_Feedback'] } : {};
    memories.push(makeMemory(`own-${String(index).padStart(2, '0')}`, {
      extractedAt: 1_700_000_000_000 + Math.floor(index / 2) * 1000,
      lastAccessed: 1_700_100_000_000 + (index % 9) * 1000,
      ...artifact,
    }));
  }
  for (let index = 0; index < 5; index += 1) {
    memories.push(makeMemory(`other-${index}`, {
      extractedAt: 1_700_050_000_000 + index,
      lastAccessed: 1_700_200_000_000,
      provenance: { subjectContactId: 'contact-b' },
    }));
  }
  memories.push(makeMemory('own-superseded', { supersededBy: 'own-00', lastAccessed: 1_700_300_000_000 }));
  return memories;
}

async function seed(pool: Pool): Promise<MemoryStorePort> {
  const store = await createPostgresMemoryStoreFromPool(pool, 4);
  for (const memory of corpus()) await store.insertMemory(memory, EMBEDDING);
  await store.insertMemory(makeMemory('own-deleted', { lastAccessed: 1_700_300_000_000 }), EMBEDDING);
  await store.softDeleteMemory('own-deleted', { deleteId: 'delete-own', deletedBy: 'tester' });
  return store;
}

const ids = (memories: readonly PurrMemory[]): string[] => memories.map(memory => memory.id);

function newestFirst(left: PurrMemory, right: PurrMemory): number {
  return right.extractedAt - left.extractedAt || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0);
}

describe('whole-corpus L2 callers read bounded pages (dnaqt)', () => {
  it('scans every active memory in keyset pages, raw and through the authorized proxy', async () => {
    await withPool(async (pool) => {
      const raw = await seed(pool);
      const authorized = createSubjectAuthorizedMemoryStore(raw, { viewerContactId: VIEWER });

      // The former unbounded authorized call returned a single page of the
      // 64 authorized (non-artifact) viewer memories.
      expect((await authorized.listMemories()).length).toBe(50);

      const rawActive = corpus().filter(memory => !memory.supersededBy).sort(newestFirst);
      const pageSizes: number[] = [];
      for await (const page of activeMemoryPages(raw)) pageSizes.push(page.length);
      expect(pageSizes.every(size => size <= 50)).toBe(true);
      expect(ids(await collectActiveMemories(raw, () => true))).toEqual(ids(rawActive));

      // The subject-authorized selectors never surface internal artifacts.
      const viewerActive = rawActive
        .filter(memory => memory.id.startsWith('own-') && !isInternalMemoryArtifact(memory));
      expect(viewerActive.length).toBe(64);
      expect(ids(await collectActiveMemories(authorized, () => true))).toEqual(ids(viewerActive));
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('answers the proactive-recall fallback with a bounded slice equal to the former whole-corpus sort', async () => {
    await withPool(async (pool) => {
      const raw = await seed(pool);
      const authorized = createSubjectAuthorizedMemoryStore(raw, { viewerContactId: VIEWER });

      // Former semantics: every authorized active memory (newest first), minus
      // internal artifacts, stable-sorted by lastAccessed, first 24.
      const formerAuthorized = corpus()
        .filter(memory => memory.id.startsWith('own-') && !memory.supersededBy)
        .sort(newestFirst)
        .filter(memory => !isInternalMemoryArtifact(memory))
        .sort((left, right) => right.lastAccessed - left.lastAccessed)
        .slice(0, RECALL_SLICE);
      expect(formerAuthorized.length).toBe(RECALL_SLICE);
      expect(ids(await authorized.getRecentlyAccessedMemories(RECALL_SLICE))).toEqual(ids(formerAuthorized));
      expect(ids(await collectProactiveRecallCandidates(authorized, 'channel-without-memories')))
        .toEqual(ids(formerAuthorized));

      const formerRaw = corpus()
        .filter(memory => !memory.supersededBy)
        .sort(newestFirst)
        .filter(memory => !isInternalMemoryArtifact(memory))
        .sort((left, right) => right.lastAccessed - left.lastAccessed)
        .slice(0, RECALL_SLICE);
      expect(ids(await raw.getRecentlyAccessedMemories(RECALL_SLICE))).toEqual(ids(formerRaw));
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('a vector search reads its candidates, not the whole index', () => {
  const CORPUS = 5 * ANN_MIN_CANDIDATES;
  const OTHER = 'contact-b';
  /** Evenly spread: memory 1 is nearest to the first axis, the last one opposite. */
  const HALF_CIRCLE = `ARRAY[cos(pi() * g / ${CORPUS}), sin(pi() * g / ${CORPUS}), 0, 0]`;
  /** Ten narrow groups, as memories of ten subjects. The index reaches some groups late, after farther ones. */
  const TEN_GROUPS = 'ARRAY(SELECT sin(1.7 * (g / 10 % 10 + 1) * d) + 0.05 * sin(g * d) FROM generate_series(1, 32) d)';

  /** Every tenth memory belongs to the other person. One connection, because a backend reports only its own reads. */
  async function withMemories(
    dims: number,
    direction: string,
    handler: (store: MemoryStorePort, pool: Pool) => Promise<void>,
  ): Promise<void> {
    await withPool(async (pool) => {
      await createPostgresMemoryStoreFromPool(pool, dims, { subjectBackfill: false, awaitAnnIndexBuild: true });
      await pool.query(`
        INSERT INTO l2_memories (
          id, text, type, importance, confidence, emotional_valence, salience, source_ref, source_type,
          provenance_json, extracted_at, last_accessed, access_count, sensitivity, embedding
        )
        SELECT 'memory-' || g, 'seeded memory ' || g, 'semantic', 0.5, 0.5, 0, 0.5, 'seed:vectors', 'unknown',
          jsonb_build_object('subjectContactId', CASE WHEN g % 10 = 0 THEN $3::text ELSE $2::text END),
          1700000000000 + g, 1700000000000, 0, 'personal', ${direction}::vector
        FROM generate_series(1, $1::integer) g
      `, [CORPUS, VIEWER, OTHER]);
      const store = await createPostgresMemoryStoreFromPool(pool, dims, { awaitAnnIndexBuild: true });
      // The index also hands out the row versions that the subject backfill has just replaced.
      await pool.query('VACUUM ANALYZE l2_memories');
      // So small a table would simply be sorted; without that the vector index is the only way to the nearest.
      await pool.query('SET enable_sort = off');
      await handler(store, pool);
    }, 1);
  }

  /** The vector along one axis. */
  function along(axis: number, dims: number): Float32Array {
    return Float32Array.from({ length: dims }, (_, index) => (index === axis ? 1 : 0));
  }

  async function searchAs(
    store: MemoryStorePort,
    viewerContactId: string,
    embedding: Float32Array,
    threshold: number,
  ): Promise<{ nearest: string[]; total: number }> {
    const { memories, total } = await store.queryAuthorizedMemorySubjects({
      authorization: {
        action: 'embedding',
        viewerContactIds: [viewerContactId],
        allowedSubjectClasses: ['single_contact'],
        allowedViewerRelations: ['self'],
        classifierVersion: MEMORY_SUBJECT_CLASSIFIER_VERSION,
        grantBindings: [],
      },
      selector: { kind: 'embedding_search', embedding, threshold, limit: 3 },
    });
    return { nearest: ids(memories), total };
  }

  /** Entries the vector index hands out for one search. */
  async function entriesRead(pool: Pool, search: () => Promise<unknown>): Promise<number> {
    const reported = async (): Promise<number> => {
      await pool.query('SELECT pg_stat_force_next_flush()');
      const rows = await pool.query<{ entries: string }>(
        'SELECT idx_tup_read AS entries FROM pg_stat_user_indexes WHERE indexrelname = $1',
        [l2EmbeddingAnnIndexName(4)],
      );
      return Number(rows.rows[0]?.entries);
    };
    const before = await reported();
    await search();
    return await reported() - before;
  }

  it('stops at the candidate pool when fewer memories than that are similar enough', async () => {
    await withMemories(4, HALF_CIRCLE, async (store, pool) => {
      const authorized = createSubjectAuthorizedMemoryStore(store, { viewerContactId: VIEWER });
      for (const memories of [store, authorized]) {
        const search = async (): Promise<string[]> => ids(
          await memories.searchByEmbedding(along(0, 4), 0.9, 3, undefined, { authorization: 'bypass-system-internal' }),
        );
        expect(await search()).toEqual(['memory-1', 'memory-2', 'memory-3']);
        const entries = await entriesRead(pool, search);
        expect(entries).toBeGreaterThan(0);
        expect(entries).toBeLessThan(CORPUS / 4);
      }
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('finds and counts what is similar enough among the memories of a person who has few', async () => {
    await withMemories(4, HALF_CIRCLE, async (store) => {
      const nearestOfOther = ['memory-10', 'memory-20', 'memory-30'];
      expect(await searchAs(store, OTHER, along(0, 4), 0.1)).toEqual({ nearest: nearestOfOther, total: 46 });
      expect(await searchAs(store, OTHER, along(0, 4), 0.9999)).toEqual({ nearest: [], total: 0 });
      // Almost half of the viewer's nine hundred are similar enough: the pool ends before they do.
      expect(await searchAs(store, VIEWER, along(0, 4), 0.1))
        .toEqual({ nearest: ['memory-1', 'memory-2', 'memory-3'], total: ANN_MIN_CANDIDATES });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps the near memories that the index reaches after farther ones', async () => {
    await withMemories(32, TEN_GROUPS, async (store) => {
      const totals: number[] = [];
      for (const axis of [0, 1, 2, 3]) {
        totals.push((await searchAs(store, OTHER, along(axis, 32), -1)).total);
      }
      // Fewer than the pool holds, so every one of them belongs to the answer.
      expect(totals).toEqual([100, 100, 100, 100]);
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('the social graph builder reads all rooms with one statement', () => {
  /** The builder's reader as the schedulers wire it, over the rooms one visitor was seen in. */
  async function graphStack(pool: Pool) {
    const statements = recordStatements(pool);
    const store = await createPostgresMemoryStoreFromPool(pool, 4);
    const contacts = await createPostgresContactStore('postgres://unused', undefined, { pool });
    const visitor = await contacts.upsert({
      displayName: 'Avery', discordUserId: 'avery-discord', trustLevel: 'trusted', relationshipType: 'friend',
    });
    const reader = createSocialGraphBuilderMemoryReader({
      listRoomChannelIds: async () => (await contacts.listKnownRooms({ limit: 500 })).map(room => room.channelId),
      memoryStore: store,
    });
    return {
      statements,
      store,
      contacts,
      reader,
      visit: async (channelId: string): Promise<void> => {
        await contacts.recordChannelActivity(visitor.id, 'discord', channelId, 'private');
      },
      remember: async (
        id: string,
        channelId: string,
        extractedAt: number,
        overrides: Partial<PurrMemory> = {},
      ): Promise<void> => {
        await store.insertMemory(makeMemory(id, {
          sourceRef: `${channelId}:${id}`,
          extractedAt,
          provenance: { channelId, addressMode: 'reply_to_user' },
          ...overrides,
        }), EMBEDDING);
      },
    };
  }

  it('sends the same statements for two rooms and for fifty', async () => {
    await withPool(async (pool) => {
      const { statements, contacts, reader, visit, remember } = await graphStack(pool);
      const worker = new SocialGraphBuilderWorker({
        memoryReader: reader,
        contacts,
        // Nobody is named in these memories, so nothing is ever proposed.
        proposalStore: createFileSocialGraphProposalStore(join(tmpdir(), 'psfn-no-proposals.json')),
        watermarkStore: { get: createEmptySocialGraphBuilderWatermark, set: () => undefined },
      });
      const sent: number[] = [];
      let rooms = 0;
      for (const known of [2, 50]) {
        for (; rooms < known; rooms += 1) {
          await visit(`room-${rooms}`);
          await remember(`said-in-${rooms}`, `room-${rooms}`, 1_700_000_000_000 + rooms);
        }
        const before = statements.length;
        expect((await worker.run()).scanned).toBe(known);
        sent.push(statements.length - before);
      }
      expect(sent[1]).toBe(sent[0]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('hands out what lies after the cursor, oldest first and each memory once', async () => {
    await withPool(async (pool) => {
      const { store, reader, visit, remember } = await graphStack(pool);
      expect(await reader.listRoomScopedMemoriesSince(0, undefined, 500)).toEqual([]);

      // The second room's id begins with the first one's.
      for (const channelId of ['hall', 'hall:annex', 'yard']) await visit(channelId);
      await remember('latest', 'yard', 4_000);
      await remember('early', 'hall:annex', 1_000);
      // The cursor compares ids as JavaScript does: capitals come first.
      await remember('a-tie', 'hall', 2_000);
      await remember('B-tie', 'yard', 2_000);
      await remember('overheard', 'hall', 3_000, {
        provenance: { channelId: 'hall', addressMode: 'overheard_room_context' },
      });
      await remember('from-an-unknown-room', 'cellar', 2_500);
      await remember('from-the-api', 'hall', 2_500, { provenance: { channelId: 'hall', addressMode: 'system_api' } });
      await remember('without-address', 'hall', 2_500, { provenance: { channelId: 'hall' } });
      await remember('without-channel', 'hall', 2_500, { provenance: { addressMode: 'reply_to_user' } });
      await remember('superseded', 'hall', 2_500, { supersededBy: 'early' });
      await remember('deleted', 'hall', 2_500);
      await store.softDeleteMemory('deleted', { deleteId: 'delete-room-memory', deletedBy: 'tester' });

      const read = async (sinceMs: number, sinceId: string | undefined, limit: number): Promise<string[]> => (
        ids(await reader.listRoomScopedMemoriesSince(sinceMs, sinceId, limit))
      );
      expect(await read(0, undefined, 500)).toEqual(['early', 'B-tie', 'a-tie', 'overheard', 'latest']);
      // Page by page the same, also where a page ends between two memories of the same moment.
      expect(await read(0, undefined, 2)).toEqual(['early', 'B-tie']);
      expect(await read(2_000, 'B-tie', 2)).toEqual(['a-tie', 'overheard']);
      expect(await read(3_000, 'overheard', 2)).toEqual(['latest']);
      expect(await read(4_000, 'latest', 2)).toEqual([]);
      // Without an id the whole moment lies behind the cursor.
      expect(await read(2_000, undefined, 500)).toEqual(['overheard', 'latest']);
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('a health request', () => {
  it('asks the database and reads no memory', async () => {
    await withPool(async (pool) => {
      const statements = recordStatements(pool);
      const checks = buildApiHealthChecks(fromPartial({
        memoryStore: await seed(pool),
        postgresReadiness: () => ({ phase: 'ready', pending: [], readyStores: [], degraded: [] }),
      }), { enabled: false, timeoutMs: 1_000, cacheTtlMs: 1_000 });
      const before = statements.length;
      expect(await checks.memory?.()).toMatchObject({ status: 'healthy' });
      expect(statements.slice(before)).toEqual(['SELECT 1']);
    });
  }, INTEGRATION_TIMEOUT_MS);
});
