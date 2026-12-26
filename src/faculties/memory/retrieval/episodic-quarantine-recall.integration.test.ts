// Quarantine-preserving episodic recall against real PostgreSQL
// (psfn-framework-ik47b.4, criterion 6). Every scenario is metamorphic: the
// result with quarantined episodes and arcs present plus the quarantine
// filter must equal the result from a control database that never held the
// quarantined material. That proves roots, members, arcs, score, matchedTerms
// and provenance are rebuilt from retained evidence only, while clean recall
// that does not depend on a quarantined relationship survives.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { createPostgresPool, ensurePostgresSchema } from '../../../persistence/postgres.js';
import { POSTGRES_MEMORY_MIGRATIONS } from '../../../persistence/postgres/migrations.js';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { sessionEntryReader } from '../../../test-support/session-entry-reader.js';
import { EventBus, type EventMap } from '../../../shared/event-bus.js';
import { EPISODE_SEARCH_DOCUMENT_SCHEMA, EpisodeSemanticIndexer } from '../episodic/episode-index.js';
import { PostgresEpisodicStore } from '../episodic/postgres-store.js';
import type { EpisodeArcWriteInput, EpisodeCreateInput } from '../episodic/store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import { MemoryRetriever } from '../retrieval.js';
import { retrieveEpisodeDrilldown } from './episode-drilldown.js';
import { createHybridEpisodeSearch } from './episode-search.js';
import { createEpisodeSearchReads } from './episode-search-reads.js';
import {
  collectEpisodicChainProvenanceRefs,
  retrieveEpisodicTimeline,
  searchEpisodicEpisodesLexically,
  type EpisodicTimelineInput,
} from './episodic.js';
import { resolveEpisodicChains } from './episodic-resolution.js';
import type { EpisodicQuarantineWithheld } from './episodic-types.js';
import {
  filterQuarantinedEpisodicChains,
  type MemorySessionQuarantineFilter,
} from './session-quarantine.js';

const NOW = new Date('2026-07-28T12:00:00.000Z');
const CHANNEL = 'discord:dm-quarantine';
const CLEAN_SESSION = 'discord:dm-quarantine';
const RETIRED_SESSION = 'discord:retired-session';
const EMBEDDING_MODEL = { provider: 'transformers', model: 'quarantine-integration' } as const;
const PROFILE = { documentSchema: EPISODE_SEARCH_DOCUMENT_SCHEMA, ...EMBEDDING_MODEL, dimensions: 3 };

const quarantine: MemorySessionQuarantineFilter = {
  isSessionRetiredOrQuarantined: sessionId => sessionId === RETIRED_SESSION,
};

const visibility = {
  channelId: CHANNEL,
  trustLevel: 'primary' as const,
  channelDisclosure: { channelVisibility: 'private' as const, broadcast: false },
  canonicalContactId: 'contact:alex',
};

function episode(
  id: string,
  title: string,
  options: { retired?: boolean; hour: number; threadId?: string; channelId?: string; contactId?: string },
): EpisodeCreateInput {
  const sessionId = options.retired ? RETIRED_SESSION : CLEAN_SESSION;
  const startedAt = `2026-07-${String(10 + options.hour).padStart(2, '0')}T10:00:00.000Z`;
  const endedAt = `2026-07-${String(10 + options.hour).padStart(2, '0')}T10:15:00.000Z`;
  return {
    id,
    threadId: options.threadId ?? `thread:${id}`,
    channelId: options.channelId ?? CHANNEL,
    title,
    landmark: `${title} landmark`,
    startedAt,
    endedAt,
    participantContactIds: [options.contactId ?? 'contact:alex'],
    salience: { score: 0.7 },
    affect: { labels: [] },
    themes: ['quarantine-integration'],
    spanRefs: [{ spanId: `span:${id}`, channelId: CHANNEL, sessionId, startedAt, endedAt }],
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: sessionId }],
  };
}

function arc(
  id: string,
  source: string,
  target: string,
  retired = false,
  overrides: Partial<Pick<EpisodeArcWriteInput, 'salience' | 'confidence' | 'createdAt' | 'updatedAt'>> = {},
): EpisodeArcWriteInput {
  const sessionId = retired ? RETIRED_SESSION : CLEAN_SESSION;
  return {
    id,
    sourceEpisodeId: source,
    targetEpisodeId: target,
    arcKind: 'continuation',
    salience: 0.8,
    confidence: 0.85,
    themes: ['quarantine-integration'],
    spanRefs: [{ spanId: `span:${id}`, channelId: CHANNEL, sessionId }],
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: sessionId }],
    ...overrides,
  };
}

const WEAK = { salience: 0.5, confidence: 0.5 };
const STRONG = { salience: 0.95, confidence: 0.95 };
/** Older than every arc written at NOW, so a newest-first scan reaches it last. */
const OLDEST = { createdAt: '2026-07-27T12:00:00.000Z', updatedAt: '2026-07-27T12:00:00.000Z' };
const MILL_THREAD = 'thread:watermill';
/** More quarantined links than two pages at the tool's default sibling limit (12). */
const QUARANTINED_MILL_LINKS = Array.from({ length: 30 }, (_, index) => (
  `ep-mill-retired-${String(index + 1).padStart(2, '0')}`
));

// Clean material, present in both databases.
const CLEAN_EPISODES = [
  // Neighbors of a quarantined root.
  episode('ep-lamp-paint', 'Lighthouse paint colors', { hour: 1 }),
  episode('ep-lamp-lens', 'Lighthouse lens repair', { hour: 2 }),
  // Two clean episodes joined only by a quarantined arc.
  episode('ep-ferry-schedule', 'Harbor ferry schedule', { hour: 3 }),
  episode('ep-ferry-tickets', 'Harbor ferry tickets', { hour: 4 }),
  // A disconnected clean member.
  episode('ep-orchard-day', 'Orchard harvest day', { hour: 5 }),
  // A clean root with one clean leaf and one quarantined leaf.
  episode('ep-greenhouse-build', 'Greenhouse frame build', { hour: 6 }),
  episode('ep-greenhouse-glass', 'Greenhouse glass panes', { hour: 7 }),
  // A clean root with one weakly linked clean neighbor.
  episode('ep-canal-walk', 'Canal towpath walk', { hour: 11 }),
  episode('ep-canal-bridge', 'Canal bridge photographs', { hour: 12 }),
  // A clean episode only a quarantined one links to the canal.
  episode('ep-canal-lock', 'Canal lock keeper', { hour: 13 }),
  // A clean root whose clean siblings are its oldest arc and its latest thread member.
  episode('ep-mill-visit', 'Watermill visit', { hour: 14, threadId: MILL_THREAD }),
  episode('ep-mill-wheel', 'Watermill wheel turning', { hour: 17 }),
  episode('ep-mill-race', 'Watermill race walk', { hour: 18, threadId: MILL_THREAD }),
];
const CLEAN_ARCS = [
  arc('arc-greenhouse-glass', 'ep-greenhouse-glass', 'ep-greenhouse-build'),
  arc('arc-canal-bridge', 'ep-canal-bridge', 'ep-canal-walk', false, WEAK),
  arc('arc-mill-wheel', 'ep-mill-wheel', 'ep-mill-visit', false, OLDEST),
];

// Quarantined material, present only in the subject database.
const QUARANTINED_EPISODES = [
  episode('ep-lamp-root', 'Lighthouse restoration plan lighthouse restoration', { hour: 8, retired: true }),
  episode('ep-orchard-notes', 'Orchard harvest notes', { hour: 9, retired: true }),
  episode('ep-greenhouse-zeppelin', 'Greenhouse zeppelin sketch', { hour: 10, retired: true }),
  episode('ep-canal-retired-a', 'Canal retired chat one', { hour: 12, retired: true }),
  episode('ep-canal-retired-b', 'Canal retired chat two', { hour: 12, retired: true }),
  // Quarantined and also outside what this turn may see.
  episode('ep-canal-retired-elsewhere', 'Canal retired chat elsewhere', {
    hour: 11, retired: true, channelId: 'discord:other-room', contactId: 'contact:sam',
  }),
  ...QUARANTINED_MILL_LINKS.map(id => episode(id, 'Watermill retired chat', {
    hour: 15, retired: true, threadId: MILL_THREAD,
  })),
];
const QUARANTINED_ARCS = [
  // Clean arcs incident to a quarantined root are removed with it.
  arc('arc-lamp-paint', 'ep-lamp-paint', 'ep-lamp-root'),
  arc('arc-lamp-lens', 'ep-lamp-lens', 'ep-lamp-root'),
  // A quarantined arc between two clean episodes.
  arc('arc-ferry-retired', 'ep-ferry-tickets', 'ep-ferry-schedule', true),
  // A clean arc to a quarantined leaf.
  arc('arc-greenhouse-zeppelin', 'ep-greenhouse-zeppelin', 'ep-greenhouse-build'),
  // Two quarantined neighbors with stronger links than the clean one.
  arc('arc-canal-retired-a', 'ep-canal-retired-a', 'ep-canal-walk', false, STRONG),
  arc('arc-canal-retired-b', 'ep-canal-retired-b', 'ep-canal-walk', false, STRONG),
  // The only path to a clean episode leads through a quarantined one.
  arc('arc-canal-lock', 'ep-canal-lock', 'ep-canal-retired-a', false, STRONG),
  // Newer than the clean mill arc, and more of them than one page holds.
  ...QUARANTINED_MILL_LINKS.map(id => arc(`arc-${id}`, id, 'ep-mill-visit')),
];
const QUARANTINED_MARKERS = [
  ...QUARANTINED_EPISODES.map(entry => entry.id as string),
  ...QUARANTINED_ARCS.map(entry => entry.id as string),
  RETIRED_SESSION,
  'restoration',
  'zeppelin',
  'Orchard harvest notes',
  'retired chat',
];

/** Deterministic topic vectors so the semantic path ranks real candidates. */
const embedding: EmbeddingProviderPort = {
  dims: 3,
  embed: async (text) => {
    const lower = text.toLowerCase();
    if (lower.includes('lighthouse')) return new Float32Array([1, 0, 0]);
    if (lower.includes('harbor')) return new Float32Array([0, 1, 0]);
    return new Float32Array([0, 0, 1]);
  },
  embedBatch: async () => [],
};

let harness: PostgresTestHarness | null = null;
interface EpisodeDatabase { pool: Pool; store: PostgresEpisodicStore; statements: string[] }
let subject: EpisodeDatabase | null = null;
let control: EpisodeDatabase | null = null;

async function openDatabase(
  episodes: readonly EpisodeCreateInput[],
  arcs: readonly EpisodeArcWriteInput[],
): Promise<EpisodeDatabase> {
  if (!harness) throw new Error('PostgreSQL integration harness is not available');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'psfn-episodic-quarantine-recall-integration',
    allowExitOnIdle: true,
    max: 2,
  });
  const statements = recordStatements(pool);
  await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
  const store = new PostgresEpisodicStore(pool, { now: () => NOW });
  for (const entry of episodes) await store.createEpisode(entry);
  for (const entry of arcs) await store.writeEpisodeArc(entry);
  const indexer = new EpisodeSemanticIndexer(store, embedding, { ...EMBEDDING_MODEL, now: () => NOW });
  await indexer.runBackfill({ limit: episodes.length });
  return { pool, store, statements };
}

beforeAll(async () => {
  harness = await startPostgresTestHarness();
  subject = await openDatabase(
    [...CLEAN_EPISODES, ...QUARANTINED_EPISODES],
    [...CLEAN_ARCS, ...QUARANTINED_ARCS],
  );
  control = await openDatabase(CLEAN_EPISODES, CLEAN_ARCS);
}, 90_000);

afterAll(async () => {
  await subject?.pool.end();
  await control?.pool.end();
  await harness?.stop();
});

function stores(): { subjectStore: PostgresEpisodicStore; controlStore: PostgresEpisodicStore } {
  if (!subject || !control) throw new Error('quarantine recall databases are not available');
  return { subjectStore: subject.store, controlStore: control.store };
}

function expectNoQuarantinedMaterial(result: unknown): void {
  const serialized = JSON.stringify(result);
  for (const marker of QUARANTINED_MARKERS) {
    expect(serialized).not.toContain(marker);
  }
}

async function foregroundRecall(
  store: PostgresEpisodicStore,
  contextText: string,
  onQuarantineWithheld?: (withheld: EpisodicQuarantineWithheld) => void,
) {
  return resolveEpisodicChains({
    episodicStore: store,
    sessionQuarantineFilter: quarantine,
    request: {
      contextText,
      ...visibility,
      ...(onQuarantineWithheld ? { onQuarantineWithheld } : {}),
    },
    wrapError: error => (error instanceof Error ? error : new Error(String(error))),
  });
}

describe('episodic recall with quarantined roots and relationships (ik47b.4)', () => {
  it.each([
    ['a quarantined root with clean neighbors', 'lighthouse restoration', ['ep-lamp-lens', 'ep-lamp-paint']],
    ['quarantine on an arc only', 'harbor ferry', ['ep-ferry-schedule', 'ep-ferry-tickets']],
    ['disconnected members', 'orchard harvest', ['ep-orchard-day']],
    ['a clean root with one quarantined leaf', 'greenhouse zeppelin', ['ep-greenhouse-build', 'ep-greenhouse-glass']],
    ['a clean root with more quarantined links than one scan', 'visit', ['ep-mill-visit', 'ep-mill-wheel']],
  ])('foreground recall: %s keeps only independently clean evidence', async (_name, query, cleanIds) => {
    const { subjectStore, controlStore } = stores();
    const withheld = new Set<string>();
    const chains = await foregroundRecall(subjectStore, query, entry => withheld.add(`${entry.kind}:${entry.id}`));
    const expected = await foregroundRecall(controlStore, query);

    expect(chains).toEqual(expected);
    // The clean recall a database without the quarantined material returns
    // is not suppressed by the removable poisoned neighbor.
    expect(chains.flatMap(chain => chain.episodes.map(entry => entry.id)).sort()).toEqual(cleanIds);
    expect(collectEpisodicChainProvenanceRefs(chains))
      .toEqual(collectEpisodicChainProvenanceRefs(expected));
    expectNoQuarantinedMaterial(chains);
    // Content-free withheld telemetry: kind and id only, never content, and
    // only for material that is actually quarantined.
    const quarantinedKeys = new Set([
      ...QUARANTINED_EPISODES.map(entry => `episode:${entry.id as string}`),
      ...QUARANTINED_ARCS.filter(entry => entry.provenanceRefs.some(ref => ref.refId === RETIRED_SESSION))
        .map(entry => `arc:${entry.id as string}`),
    ]);
    expect([...withheld].every(key => quarantinedKeys.has(key))).toBe(true);
    expect(withheld.size).toBeGreaterThan(0);
  });

  it('a quarantined root never reaches siblings through its own relationships', async () => {
    const { subjectStore } = stores();
    const chains = await foregroundRecall(subjectStore, 'lighthouse restoration');
    for (const chain of chains) {
      // Each clean neighbor is its own root; neither chain reaches the other
      // through the removed root.
      expect(chain.episodes.map(entry => entry.id)).toEqual([chain.rootEpisodeId]);
      expect(chain.arcs).toEqual([]);
    }
  });

  it('lexical search returns the same clean results as a database without the quarantined material', async () => {
    const { subjectStore, controlStore } = stores();
    for (const query of ['lighthouse restoration', 'harbor ferry', 'orchard harvest', 'greenhouse zeppelin']) {
      const search = (store: PostgresEpisodicStore) => searchEpisodicEpisodesLexically(store, {
        query,
        ...visibility,
        sessionQuarantineFilter: quarantine,
        includeChain: chain => filterQuarantinedEpisodicChains(quarantine, [chain]).length === 1,
      });
      const results = await search(subjectStore);
      expect(results).toEqual(await search(controlStore));
      expect(results.length).toBeGreaterThan(0);
      expectNoQuarantinedMaterial(results);
    }
  });

  // The clean root is the third newest clean episode, behind thirty quarantined ones.
  it('recall and lexical search: quarantined episodes never use up a scan', async () => {
    const { subjectStore, controlStore } = stores();
    const request = { ...visibility, sessionQuarantineFilter: quarantine, scanLimit: 3 };
    const recall = async (store: PostgresEpisodicStore) => ({
      foreground: await resolveEpisodicChains({
        episodicStore: store,
        sessionQuarantineFilter: quarantine,
        request: { contextText: 'visit', ...request },
        wrapError: error => (error instanceof Error ? error : new Error(String(error))),
      }),
      lexical: await searchEpisodicEpisodesLexically(store, { query: 'visit', ...request }),
    });
    const recalled = await recall(subjectStore);
    expect(recalled).toEqual(await recall(controlStore));
    expect(recalled.foreground.map(chain => chain.rootEpisodeId)).toEqual(['ep-mill-visit']);
    expect(recalled.lexical.map(result => result.episode.id)).toEqual(['ep-mill-visit']);
    expectNoQuarantinedMaterial(recalled);
  });

  it('hybrid semantic + lexical search drops the quarantined root from both modes', async () => {
    const { subjectStore, controlStore } = stores();
    const search = async (store: PostgresEpisodicStore, withheld?: Set<string>) => (
      await createHybridEpisodeSearch({ store, embeddingService: embedding, profile: PROFILE }).search({
        query: 'lighthouse restoration',
        ...visibility,
        sessionQuarantineFilter: quarantine,
        ...(withheld
          ? { onQuarantineWithheld: (entry: EpisodicQuarantineWithheld) => { withheld.add(`${entry.kind}:${entry.id}`); } }
          : {}),
      })
    );
    const withheld = new Set<string>();
    const response = await search(subjectStore, withheld);
    const expected = await search(controlStore);

    expect(response.modes.semantic.status).toBe('completed');
    expect(response.results.some(result => result.retrievalModes.includes('semantic'))).toBe(true);
    expect(response.results).toEqual(expected.results);
    expect(response.results.map(result => result.episode.id).sort()).toEqual(['ep-lamp-lens', 'ep-lamp-paint']);
    expectNoQuarantinedMaterial(response.results);
    expect(withheld).toEqual(new Set(['episode:ep-lamp-root']));
  });

  it('the reads of one search answer every question like the store', async () => {
    const { subjectStore } = stores();
    const reads = createEpisodeSearchReads(subjectStore);
    await reads.listEpisodes({ limit: 5, order: 'desc' });
    for (const entry of [...CLEAN_EPISODES, ...QUARANTINED_EPISODES]) {
      const id = entry.id as string;
      expect(await reads.getEpisode(id)).toEqual(await subjectStore.getEpisode(id));
      // The mill visit has more arcs than three pages, most of them equally old.
      for (const offset of [0, 8, 16, 24, 32]) {
        const page = { direction: 'both', limit: 8, offset } as const;
        expect(await reads.listEpisodeArcsForEpisode(id, page))
          .toEqual(await subjectStore.listEpisodeArcsForEpisode(id, page));
      }
    }
    expect(await reads.getEpisode('ep-never-stored')).toBeUndefined();
  });

  it('hybrid search sends as many statements for many episodes as for a few', async () => {
    /**
     * The scan reaches only the walks, and the vectors, all alike, find only the
     * older ones. Each walk is linked to an older one and to a quarantined one.
     */
    const searchWalks = async (count: number) => {
      const numbers = Array.from({ length: count }, (_, index) => String(index).padStart(2, '0'));
      const database = await openDatabase(
        numbers.flatMap(number => [
          episode(`ep-walk-${number}`, 'Orchard walk', { hour: 9 }),
          episode(`ep-older-${number}`, 'Orchard walk before', { hour: 1 }),
          episode(`ep-retired-${number}`, 'Orchard walk retired chat', { hour: 2, retired: true }),
        ]),
        numbers.flatMap(number => [
          arc(`arc-older-${number}`, `ep-older-${number}`, `ep-walk-${number}`),
          arc(`arc-retired-${number}`, `ep-retired-${number}`, `ep-walk-${number}`),
        ]),
      );
      try {
        const before = database.statements.length;
        const { modes, results } = await createHybridEpisodeSearch({
          store: database.store,
          embeddingService: embedding,
          profile: PROFILE,
        }).search({
          query: 'orchard walk',
          ...visibility,
          audienceChannelId: undefined,
          sessionQuarantineFilter: quarantine,
          scanLimit: count,
          limit: count * 2,
        });
        return { modes, results, statements: database.statements.length - before };
      } finally {
        await database.pool.end();
      }
    };

    const few = await searchWalks(4);
    const many = await searchWalks(40);

    expect(few.modes.lexical.candidateCount + few.modes.semantic.candidateCount).toBe(8);
    expect(many.modes.lexical.candidateCount + many.modes.semantic.candidateCount).toBe(80);
    expect(many.results.map(result => result.chain.episodes.length)).toEqual(Array(80).fill(2));
    expectNoQuarantinedMaterial(many.results);
    expect(many.statements).toBe(few.statements);
    expect(many.statements).toBeLessThanOrEqual(10);
  });

  it('drilldown withholds a quarantined root and every quarantined relationship', async () => {
    const { subjectStore, controlStore } = stores();
    const sessionReader = sessionEntryReader([]);
    const drill = (store: PostgresEpisodicStore, episodeId: string) => retrieveEpisodeDrilldown(
      store,
      sessionReader,
      { episodeId, ...visibility, sessionQuarantineFilter: quarantine, siblingLimit: 10 },
    );

    await expect(drill(subjectStore, 'ep-lamp-root')).resolves.toBeNull();
    for (const episodeId of ['ep-lamp-paint', 'ep-ferry-schedule', 'ep-greenhouse-build']) {
      const result = await drill(subjectStore, episodeId);
      expect(result).toEqual(await drill(controlStore, episodeId));
      expectNoQuarantinedMaterial(result);
    }
    const greenhouse = await drill(subjectStore, 'ep-greenhouse-build');
    expect(greenhouse?.arcSiblings.map(sibling => sibling.episode.id)).toEqual(['ep-greenhouse-glass']);
    // A quarantined relationship never consumes a bounded sibling slot.
    for (const siblingLimit of [1, 2]) {
      const bounded = await retrieveEpisodeDrilldown(subjectStore, sessionReader, {
        episodeId: 'ep-greenhouse-build',
        ...visibility,
        sessionQuarantineFilter: quarantine,
        siblingLimit,
      });
      expect(bounded?.arcSiblings.map(sibling => sibling.episode.id)).toEqual(['ep-greenhouse-glass']);
    }
  });

  /** The timeline of a window, with the ids it reports as withheld by visibility. */
  async function timeline(store: PostgresEpisodicStore, input: Partial<EpisodicTimelineInput>) {
    const withheldIds: string[] = [];
    const entries = await retrieveEpisodicTimeline(store, {
      ...visibility,
      sessionQuarantineFilter: quarantine,
      onVisibilityWithheld: episodeId => { withheldIds.push(episodeId); },
      ...input,
    });
    return { entries, withheldIds };
  }
  const CANAL_DAY = { from: '2026-07-21T00:00:00.000Z', to: '2026-07-21T23:59:59.000Z' };
  const MILL_DAY = { from: '2026-07-24T00:00:00.000Z', to: '2026-07-24T23:59:59.000Z' };

  it('timeline: stronger quarantined neighbors never take a clean linked episode\'s place', async () => {
    const { subjectStore, controlStore } = stores();
    const result = await timeline(subjectStore, CANAL_DAY);

    expect(result).toEqual(await timeline(controlStore, CANAL_DAY));
    expect(result.entries.map(entry => entry.episode.id)).toEqual(['ep-canal-walk', 'ep-canal-bridge']);
    // The quarantined episode this turn may not see is not counted either.
    expect(result.withheldIds).toEqual([]);
    expectNoQuarantinedMaterial(result);
  });

  it('timeline: never reaches a clean episode through a quarantined one, or names it as the link', async () => {
    const { subjectStore, controlStore } = stores();
    const deep = { ...CANAL_DAY, maxDepth: 2, maxEpisodesPerRoot: 6 };
    const result = await timeline(subjectStore, deep);

    expect(result).toEqual(await timeline(controlStore, deep));
    expect(result.entries.map(entry => entry.episode.id)).not.toContain('ep-canal-lock');
    expectNoQuarantinedMaterial(result);
  });

  it('timeline: quarantined links and episodes never use up a scan', async () => {
    const { subjectStore, controlStore } = stores();
    const linked = await timeline(subjectStore, MILL_DAY);
    expect(linked).toEqual(await timeline(controlStore, MILL_DAY));
    expect(linked.entries.map(entry => entry.episode.id)).toEqual(['ep-mill-visit', 'ep-mill-wheel']);

    const window = { from: '2026-07-25T00:00:00.000Z', scanLimit: 5, maxDepth: 0 };
    const ranged = await timeline(subjectStore, window);
    expect(ranged).toEqual(await timeline(controlStore, window));
    expect(ranged.entries.map(entry => entry.episode.id)).toEqual(['ep-mill-wheel', 'ep-mill-race']);
  });

  it.each([1, 2, 12, 25])('drilldown: newer quarantined links never hide a clean sibling (limit %i)', async (siblingLimit) => {
    const { subjectStore, controlStore } = stores();
    const drill = (store: PostgresEpisodicStore) => retrieveEpisodeDrilldown(
      store,
      sessionEntryReader([]),
      { episodeId: 'ep-mill-visit', ...visibility, sessionQuarantineFilter: quarantine, siblingLimit },
    );
    const result = await drill(subjectStore);

    expect(result).toEqual(await drill(controlStore));
    expect(result?.arcSiblings.map(sibling => sibling.episode.id)).toEqual(['ep-mill-wheel']);
    expect(result?.threadSiblings.map(sibling => sibling.id)).toEqual(['ep-mill-race']);
    expectNoQuarantinedMaterial(result);
  });

  it('turn snapshots and retrieval telemetry count quarantined episodes as withheld', async () => {
    if (!subject) throw new Error('quarantine recall databases are not available');
    const telemetry: Array<EventMap['memory.retrieval']> = [];
    const eventBus = new EventBus();
    eventBus.on('memory.retrieval', payload => { telemetry.push(payload); });
    const retriever = new MemoryRetriever(
      await createPostgresMemoryStoreFromPool(subject.pool, embedding.dims),
      embedding,
      { retrievalLimit: 20 },
      eventBus,
      null,
      null,
      subject.store,
      quarantine,
    );

    const snapshot = await retriever.captureTurnMemorySnapshot('lighthouse restoration', CHANNEL, 'primary');
    expect(snapshot.episodicChains.flatMap(chain => chain.episodes.map(entry => entry.id)).sort())
      .toEqual(['ep-lamp-lens', 'ep-lamp-paint']);
    expectNoQuarantinedMaterial(snapshot.episodicChains);
    expect(snapshot.withheldSummary?.reasonCounts).toEqual({ 'session_quarantine.blocked': 1 });

    // The no-snapshot retrieval path reports the same withheld count.
    await retriever.retrieve('lighthouse restoration', CHANNEL, 'primary');
    expect(telemetry.at(-1)?.sessionQuarantineRejectedCount).toBe(1);
    expect(telemetry.at(-1)?.withheldReasonCounts).toEqual({ 'session_quarantine.blocked': 1 });
  });
});
