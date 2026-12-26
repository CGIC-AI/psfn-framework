import { afterAll, beforeAll, expect, it } from 'vitest';
import { PostgresEpisodicStore } from '../../../faculties/memory/episodic/postgres-store.js';
import { createPostgresPool, ensurePostgresSchema } from '../../../persistence/postgres.js';
import { POSTGRES_MEMORY_MIGRATIONS } from '../../../persistence/postgres/migrations.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { countReceivedRows } from '../../../test-support/received-rows.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { AdminEpisodicMemoryDataService } from './episodic-memory-service.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const PAGE_SIZE = 24;
const THREADS = 10;
const FIRST_START_MS = Date.UTC(2031, 0, 1);

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, INTEGRATION_TIMEOUT_MS);

it('opens on the newest episodes and reads no more of 1,001 than of 30', async () => {
  if (!harness) throw new Error('PostgreSQL integration harness is not available');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, { allowExitOnIdle: true, max: 2 });
  const statements = recordStatements(pool);
  const receivedRows = countReceivedRows(pool);
  try {
    await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
    const store = new PostgresEpisodicStore(pool);
    const service = new AdminEpisodicMemoryDataService(store);
    let created = 0;
    const createUpTo = async (count: number): Promise<void> => {
      for (; created < count; created += 1) {
        const startedAt = FIRST_START_MS + created * 60_000;
        await store.createEpisode({
          id: `episode-${String(created).padStart(4, '0')}`,
          threadId: `thread-${created % THREADS}`,
          title: `Episode ${created}`,
          landmark: `Landmark ${created}`,
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date(startedAt + 30_000).toISOString(),
          participantContactIds: ['contact-a'],
          salience: { score: 0.5 },
          affect: { labels: [] },
          themes: ['paging'],
          spanRefs: [{ spanId: `span-${created}` }],
          artifactRefs: [],
          provenanceRefs: [],
        });
      }
    };
    const openPage = async () => {
      const sent = statements.length;
      const received = receivedRows();
      const list = await service.listEpisodes(new URLSearchParams({ limit: String(PAGE_SIZE) }));
      const { threads } = await service.listThreads();
      return { list, threads, read: { statements: statements.length - sent, rows: receivedRows() - received } };
    };

    await createUpTo(30);
    const few = await openPage();
    await createUpTo(1_001);
    const many = await openPage();

    expect(many.list.episodes.map(episode => episode.title))
      .toEqual(Array.from({ length: PAGE_SIZE }, (_, index) => `Episode ${1_000 - index}`));
    expect(many.list.pagination).toMatchObject({ total: 1_001, hasPrevious: false, hasNext: true });
    expect(many.threads[0]).toMatchObject({
      threadId: 'thread-0',
      episodeCount: 101,
      startedAt: new Date(FIRST_START_MS).toISOString(),
      latestEpisodeTitle: 'Episode 1000',
    });
    expect(many.read).toEqual(few.read);
  } finally {
    await pool.end();
  }
}, INTEGRATION_TIMEOUT_MS);
