import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContactStorePort } from '../../../core/contacts/contact-store-port.js';
import { createDmConversationScope, createGroupConversationScope } from '../../../core/session/conversation-scope.js';
import { createDecisionRuntime } from '../../../primitives/llm/decision/decide.js';
import type { LocalDecisionBackend } from '../../../primitives/llm/decision/local-backend.js';
import type { DecisionOutcome } from '../../../primitives/llm/decision/types.js';
import { runWithRequestContext } from '../../../primitives/llm/request-context.js';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import { EPISODIC_CONTRACT_VERSION, type Episode } from '../../../shared/contracts/episodic-memory.js';
import type { CostTelemetryPort } from '../../../shared/telemetry/cost-telemetry-port.js';
import { createDefaultDecisionBackendSettings } from '../../../system/config/decision-backend-config.js';
import { InMemoryMemoryStore } from '../../../test-support/in-memory-memory-store.js';
import type { ActiveMemoryContextRequest, ActiveMemoryContextSnapshot } from '../active-context.js';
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

const DECISION_SITES = {
  'memory.query_intent': { enabled: true, threshold: 0.7, latencyBudgetMs: 60_000 },
  'memory.rerank': { enabled: true, topN: 10, latencyBudgetMs: 60_000, blendWeight: 0.5 },
};

function makeRetriever(input: {
  store: InMemoryMemoryStore;
  embeddings?: EmbeddingProviderPort;
  contacts?: ContactStorePort;
  episodes?: Episode[];
  episodicStore?: EpisodicRetrievalStore;
  filter?: MemorySessionQuarantineFilter;
  /** Answers how deep to search and, when it finds more than one memory, which of them help; without it nobody asks. */
  decide?: LocalDecisionBackend['decide'];
  onTelemetry?: (telemetry: Parameters<CostTelemetryPort['recordMemoryRetrieval']>[0]) => void;
}): MemoryRetriever {
  const retriever = new MemoryRetriever(
    input.store.asPort(),
    input.embeddings ?? embeddingService,
    { retrievalThreshold: 0.1 },
    {
      recordMemoryRetrieval: async telemetry => input.onTelemetry?.(telemetry),
      recordTurnUsage: async () => undefined,
    },
    input.contacts ?? null,
    null,
    input.episodicStore ?? makeEpisodicStore(input.episodes ?? []),
    input.filter ?? null,
    true,
  );
  if (input.decide) {
    retriever.setDecisionRuntime(createDecisionRuntime({
      local: { decide: input.decide },
      resolveSettings: () => ({
        ...createDefaultDecisionBackendSettings(),
        sites: DECISION_SITES,
      }),
    }));
  }
  return retriever;
}

const aboutATime: DecisionOutcome = {
  ok: true,
  answers: { time_scoped: { type: 'noul', pYes: 0.9 } },
  backend: 'local',
  probabilitySource: 'self_report_uncalibrated',
  latencyMs: 1,
};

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

async function search(
  retriever: MemoryRetriever,
  contextText: string,
  overrides: Partial<ActiveMemoryContextRequest> = {},
): Promise<ActiveMemoryContextSnapshot | null> {
  return await retriever.refreshActiveMemoryContext({
    contextText,
    channelId: CHANNEL,
    sessionChannelId: CHANNEL,
    trustLevel: 'primary',
    channelMeta: { isDirectMessage: true, privacyLevel: 'private_dm' },
    canonicalContactId: CONTACT,
    conversationScope: createDmConversationScope({ channelId: CHANNEL, contact: { contactId: CONTACT } }),
    ...overrides,
  });
}

async function refresh(
  retriever: MemoryRetriever,
  contextText: string,
  overrides: Partial<ActiveMemoryContextRequest> = {},
): Promise<ActiveMemoryContextSnapshot> {
  const snapshot = await search(retriever, contextText, overrides);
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

  it('looks up the people of a room one after the other, equally often for few and for many memories', async () => {
    const people = ['contact-ines', 'contact-noor', 'contact-theo'];
    const lookUps = async (memoryCount: number): Promise<{ ids: string[]; atOnce: number }> => {
      const store = makeStore(...numbered(memoryCount, 'memory').map((id, index) => {
        const contactId = people[index % people.length]!;
        return makeMemory(id, { contactId, provenance: { channelId: CHANNEL, subjectContactIds: [CONTACT, contactId] } });
      }));
      const ids: string[] = [];
      let waiting = 0;
      let atOnce = 0;
      const contacts = fromPartial<ContactStorePort>({
        getEmotionalSnapshot: async () => undefined,
        getSocialGraphEntityByContactId: async () => undefined,
        getById: async (id) => {
          ids.push(id);
          waiting += 1;
          atOnce = Math.max(atOnce, waiting);
          await new Promise(resolve => setImmediate(resolve));
          waiting -= 1;
          return fromPartial({ id, displayName: `Friend ${id}`, trustLevel: 'trusted', relationshipType: 'friend' });
        },
      });
      const found = await refresh(makeRetriever({ store, contacts }), 'which lantern does the lighthouse keeper like', {
        channelMeta: { isDirectMessage: false, privacyLevel: 'invite_only' },
        conversationScope: createGroupConversationScope({ channelId: CHANNEL }),
      });
      for (const contactId of people) expect(found.contextBlock).toContain(`Friend ${contactId}`);
      return { ids: ids.sort(), atOnce };
    };

    const few = await lookUps(6);
    expect(await lookUps(60)).toEqual(few);
    expect(few.atOnce).toBe(1);
  });

  it('looks up the retired conversations five times, whatever it finds', async () => {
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
    // For the question whether anything changed at all, for the loading, for the choosing before it reads and
    // again before a model may see what was found, and for building the prompt.
    expect(reads).toEqual({ list: 5, single: 0 });

    // The second search finds nothing of the first, so memories and episodes are kept from it and checked again.
    for (const memory of harbour) store.softDeleteMemory(memory.id);
    insert(store, ...numbered(3, 'rose').map(id => makeMemory(id, { text: `The garden grows ${id}` })));
    const second = await refresh(retriever, 'tell me about roses growing in our garden');
    expect(second.contextBlock).toContain('The garden grows rose-000');
    expect(second.contextBlock).toContain('prefers lantern harbour-000');
    expect(second.contextBlock).toContain('A lantern festival');
    expect(reads).toEqual({ list: 10, single: 0 });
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

  it.each(['direct search', 'refresh'])('shows no model what was withdrawn while a %s waited for anything', async (kind) => {
    const kept = [makeMemory('kept'), makeMemory('kept-too')];
    const byMeaning = makeMemory('by-meaning');
    const byWords = makeMemory('by-words', { text: 'A lantern of the lighthouse stands in the garden' });
    const shownWhenWithdrawnDuring = async (moment: number): Promise<{ shown: string; waits: string[] }> => {
      const { filter, withdrawWhileSearching } = makeWithdrawal();
      withdrawWhileSearching.ids = [byMeaning.id, byWords.id];
      const store = makeStore(...kept, byMeaning, byWords);
      summarize(store, [kept[0]!.id]);
      const shown: string[] = [];
      const waits: string[] = [];
      const wait = (what: string): void => {
        if (shown.length > 0) return;
        waits.push(what);
        if (waits.length === moment) withdrawWhileSearching.run();
      };
      for (const method of ['getRecentContactShape', 'queryAuthorizedMemorySubjects', 'aggregateAuthorizedMemorySubjects'] as const) {
        const ask = store[method].bind(store) as (...input: unknown[]) => unknown;
        vi.spyOn(store, method).mockImplementation(((...input: unknown[]) => {
          wait(method);
          return ask(...input);
        }) as never);
      }
      const retriever = makeRetriever({
        store,
        filter,
        embeddings: {
          ...embeddingService,
          embed: async (text) => {
            wait('embed');
            return vectorFor(text);
          },
        },
        decide: async ({ siteId, state }) => {
          if (siteId === 'memory.rerank') {
            shown.push(JSON.stringify(state));
          } else {
            // The answer comes last, also for a refresh, which asks before it reads.
            for (let before = -1; before < waits.length;) {
              before = waits.length;
              await new Promise(resolve => setImmediate(resolve));
            }
            wait(siteId);
          }
          return { ok: false, reason: 'error', backend: 'local', latencyMs: 1 };
        },
      });
      const question = 'which lantern does the lighthouse keeper like best in the harbour';
      if (kind === 'refresh') await refresh(retriever, question);
      else await retriever.retrieve(question, CHANNEL, 'primary', { isDirectMessage: true }, CONTACT);
      expect(shown).toHaveLength(1);
      return { shown: shown[0]!, waits };
    };

    const { shown, waits } = await shownWhenWithdrawnDuring(0);
    for (const { text } of [...kept, byMeaning, byWords]) expect(shown).toContain(text);
    expect(waits.at(-1)).toBe('memory.query_intent');
    for (const [index, wait] of waits.entries()) {
      const without = (await shownWhenWithdrawnDuring(index + 1)).shown;
      for (const { text } of kept) expect(without).toContain(text);
      for (const { text } of [byMeaning, byWords]) expect(without, `wait ${index + 1}, ${wait}`).not.toContain(text);
    }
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

describe('loading the memories for an answer', () => {
  const question = 'which lantern does the lighthouse keeper like best in the harbour';

  it('looks for the meaning while the other memories are still being read', async () => {
    const store = makeStore(makeMemory('kept'));
    const searched = Promise.withResolvers<undefined>();
    const searchByMeaning = store.queryAuthorizedMemorySubjects.bind(store);
    vi.spyOn(store, 'queryAuthorizedMemorySubjects').mockImplementation(async (query) => {
      if (query.selector.kind === 'embedding_search') searched.resolve(undefined);
      return await searchByMeaning(query);
    });
    // The first of the other reads has no answer before the search by meaning runs.
    vi.spyOn(store, 'getRecentContactShape').mockImplementation(() => searched.promise as never);

    expect((await refresh(makeRetriever({ store }), question)).selectedMemoryIds).toEqual(['kept']);
  });

  it('reads the other memories while the embedding is still on its way', async () => {
    const store = makeStore(makeMemory('kept'));
    const lastRead = Promise.withResolvers<undefined>();
    const episodicStore = makeEpisodicStore([makeEpisode('evening')]);
    const listEpisodes = episodicStore.listEpisodes.bind(episodicStore);
    const retriever = makeRetriever({
      store,
      episodicStore: {
        ...episodicStore,
        listEpisodes: async (options) => {
          lastRead.resolve(undefined);
          return await listEpisodes(options);
        },
      },
      embeddings: {
        ...embeddingService,
        embed: async (text) => {
          await lastRead.promise;
          return vectorFor(text);
        },
      },
    });

    const found = await refresh(retriever, question);
    expect(found.selectedMemoryIds).toEqual(['kept']);
    expect(found.contextBlock).toContain('A lantern festival evening');
  });

  it('reads the newest memories with a person once', async () => {
    const store = makeStore(...numbered(30, 'evening').map((id, index) => makeMemory(id, {
      type: 'emotional',
      text: `A quiet evening in the garden, number ${index}`,
      extractedAt: Date.now() - index * 60_000,
    })));
    const slices = vi.spyOn(store, 'aggregateAuthorizedMemorySubjects');

    const found = await refresh(makeRetriever({ store }), question);
    expect(slices.mock.calls.map(([query]) => query.selector).filter(({ kind }) => kind === 'contact_filter'))
      .toEqual([{ kind: 'contact_filter', contactId: CONTACT, limit: 24 }]);
    expect(found.contextBlock).toContain('number 0');
  });

  it('reports the time of the loading, which is no part of the total', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const onTelemetry = vi.fn();
      await refresh(makeRetriever({
        store: makeStore(makeMemory('kept')),
        embeddings: {
          ...embeddingService,
          embed: async (text) => {
            vi.advanceTimersByTime(400);
            return vectorFor(text);
          },
        },
        onTelemetry,
      }), question);
      expect(onTelemetry.mock.lastCall?.[0].stageTimingsMs).toMatchObject({ loading: 400, total: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['search by meaning', 'reading of the other memories'])('reads nothing more once the %s has failed', async (failing) => {
    const kept = makeMemory('kept');
    const store = makeStore(kept);
    summarize(store, [kept.id]);
    const embed = vi.fn(embeddingService.embed);
    const episodicStore = makeEpisodicStore([makeEpisode('evening')]);
    const retriever = makeRetriever({ store, episodicStore, embeddings: { ...embeddingService, embed } });
    await refresh(retriever, question);

    // One half fails while the other waits for its first answer.
    const summary = store.getRecentContactShape(CONTACT);
    const firstRead = vi.spyOn(store, 'getRecentContactShape');
    const answered = Promise.withResolvers<undefined>();
    if (failing === 'search by meaning') {
      embed.mockRejectedValue(new Error('no answer'));
      firstRead.mockReturnValue(answered.promise.then(() => summary) as never);
    } else {
      embed.mockReturnValue(answered.promise.then(() => vectorFor(question)));
      firstRead.mockRejectedValue(new Error('no answer') as never);
    }
    const reads = [
      vi.spyOn(store, 'queryAuthorizedMemorySubjects'),
      vi.spyOn(store, 'aggregateAuthorizedMemorySubjects'),
      vi.spyOn(episodicStore, 'listEpisodes'),
    ];
    expect(await search(retriever, `${question}?`)).toMatchObject({
      refreshStatus: 'degraded',
      lastRefreshError: 'no answer',
    });
    answered.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it('keeps the last good memories when both halves of the loading fail, one after the other', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const store = makeStore(makeMemory('kept'));
      const embed = vi.fn(embeddingService.embed);
      const retriever = makeRetriever({ store, embeddings: { ...embeddingService, embed } });
      const { contextBlock } = await refresh(retriever, question);

      const shapeRead = Promise.withResolvers<undefined>();
      vi.spyOn(store, 'getRecentContactShape').mockImplementation(() => shapeRead.promise as never);
      embed.mockRejectedValue(new Error('no embedding'));
      expect(await search(retriever, `${question}?`)).toMatchObject({
        refreshStatus: 'degraded',
        lastRefreshError: 'no embedding',
        contextBlock,
      });
      shapeRead.reject(new Error('no answer'));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('asking how deep to search', () => {
  const question = 'which lantern did the lighthouse keeper like in the harbour';

  it('asks while the memories load, and not again as long as nothing changed', async () => {
    const store = Object.assign(makeStore(makeMemory('kept')), { getRetrievalCorpusVersion: () => 1 });
    const asked = Promise.withResolvers<undefined>();
    // The first read has no answer before the question is asked.
    vi.spyOn(store, 'getRecentContactShape').mockImplementation(() => asked.promise as never);
    const decide = vi.fn<LocalDecisionBackend['decide']>(async () => {
      asked.resolve(undefined);
      return aboutATime;
    });
    const onTelemetry = vi.fn();
    const retriever = makeRetriever({ store, decide, onTelemetry });

    const found = await refresh(retriever, question);
    expect(found.selectedMemoryIds).toEqual(['kept']);
    expect(onTelemetry.mock.lastCall?.[0]).toMatchObject({
      queryIntentDecision: { outcome: 'applied', backend: 'local', changed: true },
    });
    expect(await refresh(retriever, question)).toEqual(found);
    expect(decide.mock.calls.map(([request]) => request.state)).toEqual([{ turn: question }]);
  });

  it('keeps the question of a private reflection private', async () => {
    const channelId = 'internal:reflection:evening';
    const decide = vi.fn<LocalDecisionBackend['decide']>(async () => aboutATime);
    await runWithRequestContext({
      channelId,
      requesterProvenance: 'self_directed',
      requestAudience: 'self',
    }, () => search(makeRetriever({ store: makeStore(makeMemory('kept')), decide }), question, {
      channelId,
      sessionChannelId: channelId,
      channelMeta: undefined,
      canonicalContactId: undefined,
      conversationScope: undefined,
      callerContext: { accessScope: 'companion_self_reflection' },
    }));
    expect(decide.mock.calls.map(([{ workSpec }]) => workSpec.correlation?.telemetryVisibility))
      .toEqual(['companion_private']);
  });

  it('finds the same memories when the question fails, and waits for nobody when the loading fails', async () => {
    const store = makeStore(makeMemory('kept'));
    const decide = vi.fn<LocalDecisionBackend['decide']>().mockRejectedValueOnce(new Error('no answer'));
    const onTelemetry = vi.fn();
    const retriever = makeRetriever({ store, decide, onTelemetry });
    const found = await refresh(retriever, question);
    expect(found.selectedMemoryIds).toEqual(['kept']);
    expect(onTelemetry.mock.lastCall?.[0]).toMatchObject({
      queryIntentDecision: { outcome: 'error', failureReason: 'thrown' },
    });

    decide.mockReturnValue(new Promise(() => undefined));
    vi.spyOn(store, 'getRecentContactShape').mockRejectedValue(new Error('no memories') as never);
    expect(await search(retriever, `${question}?`)).toMatchObject({
      refreshStatus: 'degraded',
      lastRefreshError: 'no memories',
      contextBlock: found.contextBlock,
    });
    expect(decide).toHaveBeenCalledTimes(2);
  });
});
