import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDmConversationScope } from '../../../core/session/conversation-scope.js';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import { EPISODIC_CONTRACT_VERSION, type Episode } from '../../../shared/contracts/episodic-memory.js';
import { InMemoryMemoryStore } from '../../../test-support/in-memory-memory-store.js';
import type { ActiveMemoryContextSnapshot } from '../active-context.js';
import { MemoryRetriever } from '../retrieval.js';
import type { MemoryType, PurrMemory } from '../types.js';
import type { EpisodicRetrievalStore } from './episodic.js';
import type { MemorySessionQuarantineFilter } from './session-quarantine.js';

const CHANNEL = 'api:harbour';
const CONTACT = 'contact-mira';

/** Texts about the garden lie at a right angle to all others. */
const embeddingService: EmbeddingProviderPort = {
  dims: 2,
  embed: async text => vectorFor(text),
  embedBatch: async texts => texts.map(vectorFor),
};

function vectorFor(text: string): Float32Array {
  return new Float32Array(text.includes('garden') ? [0, 1] : [1, 0]);
}

function makeMemory(id: string, overrides: Partial<PurrMemory> = {}): PurrMemory {
  const now = Date.now();
  return {
    id,
    text: `The lighthouse keeper prefers lantern ${id} in the harbour`,
    type: 'semantic',
    importance: 0.8,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.8,
    sourceRef: `${CHANNEL}:extract|source:session|session:talk-${id}|operation:extract`,
    provenance: { channelId: CHANNEL, sessionId: `talk-${id}` },
    provenanceRefs: [`session:talk-${id}`],
    extractedAt: now,
    lastAccessed: now,
    accessCount: 1,
    tags: [],
    sensitivity: 'public',
    contactId: CONTACT,
    ...overrides,
  };
}

/** Found by meaning and by recent words only: the text search of the double finds every memory with an "a" in it. */
function makeStore(...memories: PurrMemory[]): InMemoryMemoryStore {
  const store = new InMemoryMemoryStore();
  vi.spyOn(store, 'searchByText').mockReturnValue([]);
  insert(store, ...memories);
  return store;
}

function insert(store: InMemoryMemoryStore, ...memories: PurrMemory[]): void {
  for (const memory of memories) store.insertMemory(memory, vectorFor(memory.text));
}

function makeEpisode(id: string): Episode {
  return {
    schemaVersion: EPISODIC_CONTRACT_VERSION,
    id,
    title: `A lantern festival ${id}`,
    landmark: 'the harbour full of lantern light',
    startedAt: '2026-01-10T10:00:00.000Z',
    endedAt: '2026-01-10T10:30:00.000Z',
    threadId: `talk-${id}`,
    channelId: CHANNEL,
    participantContactIds: [CONTACT],
    salience: { score: 0.8, novelty: 0.5, emotionalIntensity: 0.4 },
    affect: { valence: 0.4, arousal: 0.3, dominance: 0.5, labels: ['warm'] },
    themes: ['lantern'],
    spanRefs: [{ spanId: `${id}:span`, sessionId: `talk-${id}` }],
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: `talk-${id}` }],
    createdAt: '2026-01-10T10:30:00.000Z',
    updatedAt: '2026-01-10T10:30:00.000Z',
  };
}

function makeEpisodicStore(episodes: Episode[]): EpisodicRetrievalStore {
  return {
    listEpisodes: async options => episodes.slice(options?.offset ?? 0, (options?.offset ?? 0) + (options?.limit ?? 50)),
    searchByTime: async () => [],
    getEpisode: async id => episodes.find(episode => episode.id === id) ?? null,
    listEpisodeArcsForEpisode: async () => [],
  };
}

function numbered(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, '0')}`);
}

function summarize(store: InMemoryMemoryStore, sourceMemoryIds: string[]): void {
  store.upsertRecentContactShape({
    schemaVersion: 1,
    contactId: CONTACT,
    summary: 'Mira looks after the lighthouse.',
    sourceMemoryIds,
    confidenceScore: 0.9,
    noveltyScore: 0.4,
    updatedAt: Date.now(),
    freshUntil: Date.now() + 3_600_000,
  });
}

function makeRetriever(input: {
  store: InMemoryMemoryStore;
  episodes?: Episode[];
  filter?: MemorySessionQuarantineFilter;
  onTelemetry?: () => void;
}): MemoryRetriever {
  return new MemoryRetriever(
    input.store.asPort(),
    embeddingService,
    { retrievalThreshold: 0.1 },
    { recordMemoryRetrieval: async () => input.onTelemetry?.(), recordTurnUsage: async () => undefined },
    null,
    null,
    makeEpisodicStore(input.episodes ?? []),
    input.filter ?? null,
    true,
  );
}

/** The numbers of a search are reported after its last choice and before the prompt is built: a moment to withdraw. */
function makeWithdrawal(): {
  filter: MemorySessionQuarantineFilter;
  withdrawWhileSearching: { ids: string[]; run: () => void };
} {
  const retired = new Set<string>();
  const withdrawWhileSearching = {
    ids: [] as string[],
    run: () => {
      for (const id of withdrawWhileSearching.ids) retired.add(`talk-${id}`);
    },
  };
  return {
    filter: {
      isSessionRetiredOrQuarantined: sessionId => retired.has(sessionId),
      getRetiredLogicalSessionIds: () => new Set(retired),
    },
    withdrawWhileSearching,
  };
}

async function refresh(retriever: MemoryRetriever, contextText: string): Promise<ActiveMemoryContextSnapshot> {
  const snapshot = await retriever.refreshActiveMemoryContext({
    contextText,
    channelId: CHANNEL,
    sessionChannelId: CHANNEL,
    trustLevel: 'primary',
    channelMeta: { isDirectMessage: true, privacyLevel: 'private_dm' },
    canonicalContactId: CONTACT,
    conversationScope: createDmConversationScope({ channelId: CHANNEL, contact: { contactId: CONTACT } }),
  });
  expect(snapshot?.refreshStatus).toBe('ready');
  return snapshot!;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cost of one memory search', () => {
  it('splits the conversation into words equally often for few and for many memories', async () => {
    const contextText = 'which lantern does the lighthouse keeper like best in the harbour';
    const types: MemoryType[] = ['semantic', 'boundary', 'emotional'];
    const splits = async (memoryCount: number): Promise<number> => {
      const store = makeStore(...numbered(memoryCount, 'memory').map((id, index) => makeMemory(id, {
        type: types[index % types.length]!,
        tags: ['preference', 'durable'],
      })));
      const retriever = makeRetriever({ store });
      const lowerCased = vi.spyOn(String.prototype, 'toLowerCase');
      const block = await retriever.retrieve(contextText, CHANNEL, 'primary', { isDirectMessage: true }, CONTACT);
      const count = lowerCased.mock.contexts.filter(text => String(text) === contextText).length;
      lowerCased.mockRestore();
      expect(block).toContain('prefers lantern');
      return count;
    };

    expect(await splits(36)).toBe(await splits(3));
  });

  it('asks the store equally often for few and for many memories', async () => {
    const questions = async (memoryCount: number): Promise<string[]> => {
      const store = makeStore(...numbered(memoryCount, 'memory').map(id => makeMemory(id)));
      const rows = vi.spyOn(store, 'queryAuthorizedMemorySubjects');
      const slices = vi.spyOn(store, 'aggregateAuthorizedMemorySubjects');
      await refresh(makeRetriever({ store }), 'which lantern does the lighthouse keeper like best in the harbour');
      return [...rows.mock.calls, ...slices.mock.calls].map(([input]) => input.selector.kind);
    };

    expect(await questions(600)).toEqual(await questions(80));
  });

  it('looks up the retired conversations once per phase, whatever it finds', async () => {
    const reads = { list: 0, single: 0 };
    const filter: MemorySessionQuarantineFilter = {
      isSessionRetiredOrQuarantined: () => {
        reads.single += 1;
        return false;
      },
      getRetiredLogicalSessionIds: () => {
        reads.list += 1;
        return new Set(['talk-elsewhere']);
      },
    };
    const harbour = numbered(30, 'harbour').map(id => makeMemory(id, { type: 'emotional' }));
    const store = makeStore(...harbour);
    summarize(store, harbour.slice(0, 5).map(memory => memory.id));
    const retriever = makeRetriever({ store, filter, episodes: numbered(30, 'evening').map(makeEpisode) });

    const first = await refresh(retriever, 'which lantern does the lighthouse keeper like');
    expect(first.contextBlock).toContain('prefers lantern harbour-000');
    expect(first.contextBlock).toContain('A lantern festival');
    // One for the question whether anything changed at all, then loading, choosing and building the prompt.
    expect(reads).toEqual({ list: 4, single: 0 });

    // The second search finds nothing of the first, so memories and episodes are kept from it and checked again.
    for (const memory of harbour) store.softDeleteMemory(memory.id);
    insert(store, ...numbered(3, 'rose').map(id => makeMemory(id, { text: `The garden grows ${id}` })));
    const second = await refresh(retriever, 'tell me about roses growing in our garden');
    expect(second.contextBlock).toContain('The garden grows rose-000');
    expect(second.contextBlock).toContain('prefers lantern harbour-000');
    expect(second.contextBlock).toContain('A lantern festival');
    expect(reads).toEqual({ list: 8, single: 0 });
  });

  it('leaves out what was withdrawn while the search ran', async () => {
    const { filter, withdrawWhileSearching } = makeWithdrawal();
    const kept = makeMemory('kept');
    const withdrawn = makeMemory('withdrawn');
    const formerly = makeMemory('formerly', { text: 'The garden lamp was red' });
    const feeling = makeMemory('feeling', { type: 'emotional', text: 'A quiet garden evening' });
    const store = makeStore(kept, withdrawn, formerly, feeling);
    store.recordEvolutionLink({ sourceMemoryId: kept.id, targetMemoryId: formerly.id, relation: 'refines' });
    summarize(store, [withdrawn.id]);
    const retriever = makeRetriever({
      store,
      filter,
      episodes: [makeEpisode('evening')],
      onTelemetry: withdrawWhileSearching.run,
    });
    const question = 'what changed about the lantern the lighthouse keeper prefers, and its history';
    const texts = [withdrawn.text, formerly.text, feeling.text, 'A lantern festival', 'Mira looks after'];

    const before = await refresh(retriever, question);
    expect(before.selectedMemoryIds).toEqual([kept.id, withdrawn.id]);
    for (const text of texts) expect(before.contextBlock).toContain(text);

    withdrawWhileSearching.ids = ['withdrawn', 'formerly', 'feeling', 'evening'];
    const after = await refresh(retriever, `${question}?`);
    expect(after.selectedMemoryIds).toEqual([kept.id]);
    expect(after.contextBlock).toContain(kept.text);
    for (const text of texts) expect(after.contextBlock).not.toContain(text);
  });

  it('leaves out a withdrawn memory that an earlier search had linked', async () => {
    const { filter, withdrawWhileSearching } = makeWithdrawal();
    const kept = makeMemory('kept');
    const formerly = makeMemory('formerly', { text: 'The garden lamp was red' });
    const store = makeStore(kept, formerly);
    store.recordEvolutionLink({ sourceMemoryId: kept.id, targetMemoryId: formerly.id, relation: 'refines' });
    const retriever = makeRetriever({ store, filter, onTelemetry: withdrawWhileSearching.run });
    const before = await refresh(retriever, 'what changed about the lantern, and its history');
    expect(before.contextBlock).toContain(formerly.text);

    store.softDeleteMemory(kept.id);
    store.softDeleteMemory(formerly.id);
    insert(store, makeMemory('rose', { text: 'The garden grows roses' }));
    withdrawWhileSearching.ids = ['formerly'];
    const after = await refresh(retriever, 'tell me about the roses in our garden');
    expect(after.contextBlock).toContain(kept.text);
    expect(after.contextBlock).not.toContain(formerly.text);
  });
});
