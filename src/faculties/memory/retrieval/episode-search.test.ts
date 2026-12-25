import { describe, expect, it, vi } from 'vitest';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import {
  parseEpisode,
  parseEpisodeArc,
  type Episode,
  type EpisodeArc,
} from '../../../shared/contracts/episodic-memory.js';
import type {
  EpisodeEmbeddingProfile,
  EpisodeEmbeddingStorePort,
  EpisodeSemanticCandidate,
} from '../episodic/store-port.js';
import {
  createHybridEpisodeSearch,
  type HybridEpisodeSearchStore,
} from './episode-search.js';

const PROFILE: EpisodeEmbeddingProfile = {
  documentSchema: 'l01-episode-search/1',
  provider: 'test',
  model: 'test-embedding',
  dimensions: 2,
};

function episode(id: string, title: string, overrides: Partial<Episode> = {}): Episode {
  return parseEpisode({
    schemaVersion: 2,
    id,
    title,
    landmark: `${title} became a landmark.`,
    startedAt: '2026-08-09T09:00:00.000Z',
    endedAt: '2026-08-09T09:30:00.000Z',
    channelId: 'discord:primary',
    participantContactIds: ['contact:primary'],
    salience: { score: 0.8 },
    affect: { labels: ['curious'] },
    themes: ['continuity'],
    spanRefs: [{ spanId: `${id}-span`, sessionId: 'discord:primary' }],
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: 'discord:primary' }],
    createdAt: '2026-08-09T09:30:00.000Z',
    updatedAt: '2026-08-09T09:30:00.000Z',
    ...overrides,
  });
}

function store(
  episodes: Episode[],
  semantic: EpisodeSemanticCandidate[],
  embeddingTargets: Awaited<ReturnType<EpisodeEmbeddingStorePort['listEpisodeEmbeddingTargets']>> = [],
): HybridEpisodeSearchStore {
  const byId = new Map(episodes.map(value => [value.id, value]));
  return {
    listEpisodes: vi.fn(async ({ limit } = {}) => episodes.slice(0, limit)),
    getEpisodesByIds: vi.fn(async ids => ids.flatMap(id => byId.get(id) ?? [])),
    listEpisodeArcsForEpisode: vi.fn(async () => []),
    listEpisodeArcsForEpisodes: vi.fn(async () => []),
    listEpisodeEmbeddingTargets: vi.fn(async () => embeddingTargets),
    writeEpisodeEmbedding: vi.fn(async () => true),
    recordEpisodeEmbeddingFailure: vi.fn(async () => true),
    getEpisodeEmbeddingIndexHealth: vi.fn(),
    searchEpisodesByEmbedding: vi.fn(async () => semantic),
  };
}

function embedding(
  embed: EmbeddingProviderPort['embed'] = vi.fn(async () => new Float32Array([0.2, 0.8])),
): EmbeddingProviderPort {
  return { dims: 2, embed, embedBatch: vi.fn() };
}

const foregroundInput = {
  query: 'Apollo repair',
  channelId: 'discord:primary',
  trustLevel: 'trusted' as const,
  channelDisclosure: { channelPrivacy: 'private' as const, broadcast: false },
  canonicalContactId: 'contact:primary',
  limit: 10,
};

describe('createHybridEpisodeSearch', () => {
  it('fuses lexical and semantic-only roots with deterministic mode provenance', async () => {
    const lexical = episode('episode-lexical', 'Apollo repair');
    const semanticOnly = episode('episode-semantic', 'A quiet garden', {
      themes: ['rest'],
      landmark: 'We finally let the pressure go.',
    });
    const search = createHybridEpisodeSearch({
      store: store([lexical, semanticOnly], [
        { episodeId: semanticOnly.id, similarity: 0.94 },
        { episodeId: lexical.id, similarity: 0.72 },
      ]),
      embeddingService: embedding(),
      profile: PROFILE,
    });

    const result = await search.search(foregroundInput);

    expect(result.modes).toEqual({
      lexical: { status: 'completed', candidateCount: 1 },
      semantic: { status: 'completed', candidateCount: 2 },
    });
    expect(result.degraded).toBe(false);
    expect(result.results.map(item => item.episode.id)).toEqual([
      'episode-lexical',
      'episode-semantic',
    ]);
    expect(result.results[0]).toMatchObject({
      retrievalModes: ['lexical', 'semantic'],
      lexicalScore: expect.any(Number),
      semanticSimilarity: 0.72,
    });
    expect(result.results[1]).toMatchObject({
      retrievalModes: ['semantic'],
      semanticSimilarity: 0.94,
    });
  });

  it('labels embedding failure while returning lexical evidence', async () => {
    const lexical = episode('episode-lexical', 'Apollo repair');
    const search = createHybridEpisodeSearch({
      store: store([lexical], []),
      embeddingService: embedding(vi.fn(async () => {
        throw new Error('embedding offline');
      })),
      profile: PROFILE,
    });

    const result = await search.search(foregroundInput);

    expect(result.results.map(item => item.episode.id)).toEqual(['episode-lexical']);
    expect(result.degraded).toBe(true);
    expect(result.modes.semantic).toEqual({
      status: 'failed',
      candidateCount: 0,
      error: 'embedding offline',
    });
  });

  it('reports stale semantic state instead of claiming an empty healthy index', async () => {
    const lexical = episode('episode-lexical', 'Apollo repair');
    const search = createHybridEpisodeSearch({
      store: store(
        [lexical],
        [{ episodeId: lexical.id, similarity: 0.82 }],
        [{ episode: lexical, reason: 'stale' }],
      ),
      embeddingService: embedding(),
      profile: PROFILE,
    });

    const result = await search.search(foregroundInput);

    expect(result.degraded).toBe(true);
    expect(result.modes.semantic).toEqual({
      status: 'stale',
      candidateCount: 1,
      pendingIndexCount: 1,
    });
  });

  // The stored vector holds her meaning, so its similarity would tell of it (2dkv1).
  it('leaves an episode she gave a meaning to lexical search in a companion chat', async () => {
    const companionDm = 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const own = { channelId: companionDm, spanRefs: [{ spanId: 'span', sessionId: companionDm }] };
    const meant = episode('episode-meant', 'Apollo repair', {
      ...own,
      meaning: { text: 'Morgan sobbed about it.', recordedAt: '2026-08-10T04:00:00.000Z', source: 'companion_dream_pass' },
    });
    const plain = episode('episode-plain', 'A quiet garden', own);
    const search = createHybridEpisodeSearch({
      store: store([meant, plain], [
        { episodeId: meant.id, similarity: 0.94 },
        { episodeId: plain.id, similarity: 0.72 },
      ]),
      embeddingService: embedding(),
      profile: PROFILE,
    });

    const inTheChat = { ...foregroundInput, channelId: companionDm, audienceChannelId: companionDm };
    expect((await search.search({ ...inTheChat, query: 'sobbed' })).results.map(item => item.episode.id))
      .toEqual(['episode-plain']);
    const [found] = (await search.search(inTheChat)).results;
    expect(found).toMatchObject({ retrievalModes: ['lexical'], episode: { id: 'episode-meant' } });
    expect(JSON.stringify(found)).not.toContain('sobbed');
  });

  it('applies visibility and quarantine before semantic candidates enter results', async () => {
    const visible = episode('episode-visible', 'Apollo repair');
    const foreign = episode('episode-foreign', 'Foreign account', {
      channelId: 'discord:foreign',
      participantContactIds: ['contact:foreign'],
    });
    const quarantined = episode('episode-quarantined', 'Quarantined account', {
      spanRefs: [{ spanId: 'q-span', sessionId: 'discord:quarantined' }],
      provenanceRefs: [{ kind: 'session', refId: 'discord:quarantined' }],
    });
    const search = createHybridEpisodeSearch({
      store: store([visible, foreign, quarantined], [
        { episodeId: foreign.id, similarity: 0.99 },
        { episodeId: quarantined.id, similarity: 0.98 },
        { episodeId: visible.id, similarity: 0.8 },
      ]),
      embeddingService: embedding(),
      profile: PROFILE,
    });

    const result = await search.search({
      ...foregroundInput,
      sessionQuarantineFilter: {
        isSessionRetiredOrQuarantined: id => id === 'discord:quarantined',
      },
    });

    expect(result.results.map(item => item.episode.id)).toEqual(['episode-visible']);
    expect(result.modes.semantic).toEqual({ status: 'completed', candidateCount: 1 });
  });
});

describe('the work of one episode search', () => {
  const NEWEST_LISTED = 1000;

  function arc(source: Episode, target: Episode): EpisodeArc {
    return parseEpisodeArc({
      schemaVersion: 1,
      id: `${source.id}-${target.id}`,
      sourceEpisodeId: source.id,
      targetEpisodeId: target.id,
      arcKind: 'continuation',
      salience: 0.8,
      confidence: 0.9,
      themes: ['continuity'],
      spanRefs: [],
      artifactRefs: [],
      provenanceRefs: [],
      createdAt: '2026-08-09T09:30:00.000Z',
      updatedAt: '2026-08-09T09:30:00.000Z',
    });
  }

  /**
   * As many pairs as asked for: a listed episode and a retired one only its arc
   * leads to. Both halves find every listed episode.
   */
  function pairs(count: number) {
    const listed = Array.from({ length: count }, (_, index) => episode(`listed-${index}`, 'Apollo repair'));
    const retired = Array.from({ length: count }, (_, index) => episode(`retired-${index}`, 'Apollo garden'));
    const arcs = listed.map((source, index) => arc(source, retired[index]!));
    const byId = new Map([...listed, ...retired].map(value => [value.id, value]));
    let reads = 0;
    const read = <Args extends unknown[], Result>(answer: (...args: Args) => Result) => (
      async (...args: Args): Promise<Result> => {
        reads += 1;
        return answer(...args);
      }
    );
    const touching = (ids: readonly string[]): EpisodeArc[] => (
      arcs.filter(({ sourceEpisodeId, targetEpisodeId }) => (
        ids.includes(sourceEpisodeId) || ids.includes(targetEpisodeId)
      ))
    );
    const pairStore: HybridEpisodeSearchStore = {
      ...store([], []),
      listEpisodes: read(() => listed.slice(0, NEWEST_LISTED)),
      getEpisodesByIds: read(ids => ids.flatMap(id => byId.get(id) ?? [])),
      listEpisodeArcsForEpisode: read(id => touching([id])),
      listEpisodeArcsForEpisodes: read(ids => touching(ids)),
      searchEpisodesByEmbedding: read(() => listed.map(found => ({ episodeId: found.id, similarity: 0.9 }))),
      listEpisodeEmbeddingTargets: read(() => []),
    };
    return { store: pairStore, reads: () => reads };
  }

  async function search(count: number) {
    const { store: pairStore, reads } = pairs(count);
    let turns = 0;
    let running = true;
    const countTurns = (): void => {
      if (!running) return;
      turns += 1;
      setImmediate(countTurns);
    };
    setImmediate(countTurns);
    const response = await createHybridEpisodeSearch({
      store: pairStore,
      embeddingService: embedding(),
      profile: PROFILE,
    }).search({ ...foregroundInput, audienceChannelId: undefined });
    running = false;
    return { response, reads: reads(), turns };
  }

  it('asks the store as often for many candidates as for a few', async () => {
    const few = await search(5);
    const many = await search(200);

    expect(few.response.modes.semantic.candidateCount).toBe(5);
    expect(many.response.modes.semantic.candidateCount).toBe(200);
    expect(many.response.results[0]!.chain.episodes.map(found => found.id)).toEqual(['listed-0', 'retired-0']);
    expect(many.reads).toBe(few.reads);
    expect(many.reads).toBeLessThanOrEqual(10);
  });

  it('lets other work run while it walks many chains', async () => {
    expect((await search(400)).turns).toBeGreaterThanOrEqual(10);
  });
});

