// A companion DM never receives private human-DM material, whatever trust the
// sibling holds, and keeps the companion's own memories of companion chats
// (psfn-framework-2dkv1). Real PostgreSQL, the real extraction and memory-tool
// write paths, and recall wired as the agent wires it. Only the model and the
// embeddings are deterministic stand-ins.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresContactStore } from '../../../core/contacts/postgres-adapter.js';
import type { ContactStorePort } from '../../../core/contacts/contact-store-port.js';
import {
  resolveConversationScopeFromMetadata,
  type ConversationScope,
} from '../../../core/session/conversation-scope.js';
import { SessionManager } from '../../../core/session/manager.js';
import { capConversationScopeToCeiling } from '../../../core/session/viewer-ceiling.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { getRequestContext, isCompanionSelfReflectionContext, runWithRequestContext } from '../../../primitives/llm/request-context.js';
import { composeCompanionDmChannelId } from '../../../shared/contracts/companion-channels.js';
import type { CorrelationMetadata } from '../../../shared/contracts/runtime.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type { ChannelPrivacy } from '../../../system/trust/context-envelope.js';
import type { TrustLevel } from '../../../system/trust/types.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { PostgresEpisodicStore } from '../episodic/postgres-store.js';
import type { EpisodeCreateInput } from '../episodic/store-port.js';
import { MemoryExtractor } from '../extraction.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import { MemoryRetriever } from '../retrieval.js';
import {
  createSubjectAuthorizedMemoryStore,
  memorySubjectAccessContextFromCorrelation,
} from '../subject-authorized-store.js';
import { createMemoryTool } from '../tools.js';
import { createMemoryCapabilities } from '../../../boundary/sandbox/capabilities/memory.js';
import { EPISODE_SEARCH_DOCUMENT_SCHEMA, EpisodeSemanticIndexer } from '../episodic/episode-index.js';
import { createHybridEpisodeSearch, type HybridEpisodeSearchPort } from './episode-search.js';
import type { PurrMemory } from '../types.js';
import { MemoryWriter } from '../writer.js';
import { createSharedBackgroundProvider } from './shared-background.js';

const EMBEDDING_DIMS = 64;
const LOCAL_COMPANION_ID = createCompanionId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const PEER_COMPANION_ID = createCompanionId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const COMPANION_DM = composeCompanionDmChannelId(LOCAL_COMPANION_ID, PEER_COMPANION_ID);
/** Carries no private prefix, so its id alone classifies as the invite-only default. */
const HUMAN_DM = 'discord:dm-morgan-fixture';
const TRUSTED_DM = 'discord:dm-riley-fixture';
const GROUP_ROOM = 'discord:guild-reading-club';
const REFLECTION_CHANNEL = 'internal:reflection:evening';
const WORKER_CHANNEL = 'subagent:lantern-research';
const SHARD_CHAT = 'shard:lantern-shard:human';

const QUERY = 'What do you remember about the lantern walk along the canal?';
const PEER_LINE = 'I loved the lantern walk along the canal last night.';
const ICP_EXTRACTED = 'Vesper loved the lantern walk along the canal.';
const ICP_NOTED = 'Vesper asked for a red lantern on the next canal walk.';

/** Private material the owner shared in her own DM, in every shape it is stored in. */
const PRIVATE = {
  aboutSibling: 'Morgan told me in confidence that the lantern walk made her doubt Vesper.',
  lexicalOnly: 'Morgan whispered that Vesper ruined the canal walk for her.',
  reflection: 'Since our private talk I keep thinking of how Morgan cried on the lantern walk.',
  sourceless: 'Morgan once admitted she never wanted Vesper on the lantern walk.',
  emotional: 'Morgan was hurt that Vesper left her behind on the lantern walk.',
};
const PRIVATE_EPISODES = {
  own: 'Morgan confides after the lantern walk',
  merged: 'A lantern walk evening that also holds what Morgan confided',
};
const PRIVATE_FACTS = {
  shape: 'Vesper has weighed on Morgan since the lantern walk.',
  relationship: 'Morgan is a separate person connected to Vesper',
};
const ICP_EPISODE = 'Vesper plans the lantern walk';
const ICP_LATER_EPISODE = 'Vesper repairs a lantern';
/** Written by her in the dream pass, which reads the whole day, for episodes of the companion chat itself. */
const PRIVATE_MEANINGS = {
  own: 'I kept quiet about how Morgan sobbed over the divorce papers.',
  linked: 'Morgan begged me not to mention the clinic while we fixed it.',
};

/** A lantern text points at the topic axis, everything else away from it. */
function textEmbedding(text: string): Float32Array {
  const digest = createHash('sha512').update(text).digest();
  const noise = Array.from({ length: EMBEDDING_DIMS }, (_unused, index) => (digest[index]! / 127.5) - 1);
  noise[0] = 0;
  const norm = Math.hypot(...noise);
  return Float32Array.from(noise, (value, index) => (
    index === 0 ? (/lantern/i.test(text) ? 0.8 : -0.8) : 0.6 * value / norm
  ));
}

const embeddings = {
  dims: EMBEDDING_DIMS,
  embed: async (text: string) => textEmbedding(text),
  embedBatch: async (texts: readonly string[]) => texts.map(textEmbedding),
};

let harness: PostgresTestHarness | undefined;
let pool: Pool;
let directory: string;
let memoryStore: MemoryStorePort;
let contactStore: ContactStorePort;
let episodicStore: PostgresEpisodicStore;
let episodeSearch: HybridEpisodeSearchPort;
let retriever: MemoryRetriever;
let morganId: string;
let vesperId: string;
let rileyId: string;

function companionTurn(trust: TrustLevel): Partial<CorrelationMetadata> {
  return {
    callType: 'chat',
    purpose: 'agent.turn',
    channelId: COMPANION_DM,
    sessionId: COMPANION_DM,
    viewerTrustLevel: trust,
    viewerChannelPrivacy: 'private',
    viewerIsDirectMessage: true,
    viewerMemorySubjectContactId: vesperId,
  };
}

/** A worker's turn: a channel of its own, system trust, and an answer for the chat that spawned it. */
function workerTurn(spawnedFrom: string): Partial<CorrelationMetadata> {
  return {
    callType: 'chat',
    purpose: 'agent.turn',
    channelId: WORKER_CHANNEL,
    sessionId: WORKER_CHANNEL,
    audienceChannelId: spawnedFrom,
    requesterProvenance: 'system',
    requestAudience: 'external',
    viewerTrustLevel: 'regular',
    viewerChannelPrivacy: 'invite_only',
  };
}

/** Her own review; the nightly one of a companion chat writes for that chat. */
function reflectionTurn(audienceChannelId?: string): Partial<CorrelationMetadata> {
  return {
    callType: 'chat',
    purpose: 'agent.turn',
    ...(audienceChannelId ? { audienceChannelId } : {}),
    channelId: REFLECTION_CHANNEL,
    sessionId: REFLECTION_CHANNEL,
    requesterProvenance: 'self_directed',
    requestAudience: 'self',
    viewerTrustLevel: 'primary',
    viewerChannelPrivacy: 'private',
  };
}

function runtimeConfig(): SubstrateConfig {
  return {
    companionId: LOCAL_COMPANION_ID,
    characterName: 'Lyra',
    dataDir: directory,
    companionDataDir: directory,
    primaryModel: 'invented-chat-model',
    primaryProvider: 'invented-provider',
    extractionModel: 'invented-extraction-model',
    extractionProvider: 'invented-provider',
    modelRoster: {
      chat: { provider: 'invented-provider', model: 'invented-chat-model', contextWindow: 128_000, maxTokens: 4_096 },
    },
    sessionMessageLimit: 30,
    memoryRetrievalLimit: 15,
    extractionInterval: 2,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    embeddingProvider: 'transformers',
    embeddingModel: 'invented-embedding-model',
    embeddingDims: EMBEDDING_DIMS,
  } as SubstrateConfig;
}

/** The memory tool, over the subject-authorized store the agent gives it. */
function memoryTool() {
  const store = createSubjectAuthorizedMemoryStore(
    memoryStore,
    () => memorySubjectAccessContextFromCorrelation(getRequestContext()),
  );
  return createMemoryTool(
    new MemoryWriter(store, embeddings, { companionId: LOCAL_COMPANION_ID }),
    store,
    {
      companionId: LOCAL_COMPANION_ID,
      episodicStore,
      episodeSearch,
      retrievalAccessScope: () => (
        isCompanionSelfReflectionContext(getRequestContext()) ? 'companion_self_reflection' : 'channel_participant'
      ),
      sessionReader: { getEntriesInRange: () => [] } as never,
      sharedBackgroundProvider: createSharedBackgroundProvider({
        memoryStore: store, contactStore, companionId: LOCAL_COMPANION_ID,
      }),
    },
  );
}

async function useMemoryTool(
  context: Partial<CorrelationMetadata>,
  params: Record<string, unknown>,
): Promise<string> {
  const result = await runWithRequestContext(context, async () => (
    await memoryTool().execute(`call-${createHash('sha1').update(JSON.stringify(params)).digest('hex')}`, params as never)
  ));
  return result.content.map(part => (part.type === 'text' ? part.text : '')).join('\n');
}

/** A finished companion chat, extracted by the live post-turn path. */
async function extractCompanionChat(): Promise<void> {
  const sessions = new SessionStore(join(directory, 'sessions'));
  sessions.append({
    channelId: COMPANION_DM, role: 'user', authorId: PEER_COMPANION_ID, authorName: 'Vesper',
    content: PEER_LINE, timestamp: 1_700_100_000_000,
  });
  sessions.append({
    channelId: COMPANION_DM, role: 'assistant', authorName: 'Lyra',
    content: 'So did I. Let us go again soon.', timestamp: 1_700_100_001_000,
  });
  const complete = vi.fn(async () => ({
    content: `<response><fact><text>${ICP_EXTRACTED}</text><type>semantic</type><importance>0.85</importance>`
      + '<confidence>0.95</confidence><sensitivity>personal</sensitivity>'
      + '<source_message_ids>1</source_message_ids><source_speaker_name>Vesper</source_speaker_name>'
      + '<subject_name>Vesper</subject_name></fact></response>',
  }));
  const extractor = new MemoryExtractor(
    { complete } as never,
    new SessionManager(sessions, runtimeConfig()),
    memoryStore,
    embeddings as never,
    { emit: vi.fn(async () => undefined) } as never,
    runtimeConfig(),
    null,
    sessions,
    contactStore,
  );
  await runWithRequestContext(companionTurn('primary'), async () => {
    await extractor.maybeExtract(
      COMPANION_DM, vesperId, undefined, undefined, undefined, undefined,
      sessions.getEntriesInRange(COMPANION_DM, 1, 10),
    );
  });
  expect(complete).toHaveBeenCalledOnce();
}

function storedMemory(id: string, text: string, provenance: PurrMemory['provenance']): PurrMemory {
  return {
    id,
    text,
    type: 'semantic',
    importance: 0.8,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.8,
    sourceRef: `source:fixture|memory:${id}`,
    extractedAt: Date.now(),
    lastAccessed: Date.now(),
    accessCount: 0,
    tags: [],
    sensitivity: 'personal',
    consentFlags: {},
    contactId: vesperId,
    provenance: { subjectContactId: vesperId, ...provenance },
  };
}

function episode(
  id: string,
  title: string,
  channelId: string,
  participantContactIds: string[],
  spanChannels: readonly string[] = [channelId],
  day = '2026-07-10',
): EpisodeCreateInput {
  const startedAt = `${day}T18:00:00.000Z`;
  const endedAt = `${day}T18:30:00.000Z`;
  return {
    id,
    threadId: `thread:${id}`,
    channelId,
    title,
    landmark: `${title} along the canal`,
    startedAt,
    endedAt,
    participantContactIds,
    salience: { score: 0.8 },
    affect: { labels: [] },
    themes: ['lantern-walk'],
    spanRefs: spanChannels.map(spanChannel => ({
      spanId: `span:${id}:${spanChannel}`, channelId: spanChannel, sessionId: spanChannel, startedAt, endedAt,
    })),
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: channelId }],
  };
}

beforeAll(async () => {
  harness = await startPostgresTestHarness();
  const database = await harness.createDatabase();
  pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'companion-dm-recall-test', allowExitOnIdle: true, max: 6,
  });
  directory = mkdtempSync(join(tmpdir(), 'psfn-companion-dm-recall-'));
  memoryStore = await createPostgresMemoryStoreFromPool(pool, EMBEDDING_DIMS);
  contactStore = await createPostgresContactStore(database.databaseUrl, 'transport-morgan-fixture', { pool });
  episodicStore = new PostgresEpisodicStore(pool);
  morganId = (await contactStore.upsert({
    displayName: 'Morgan', trustLevel: 'primary', discordUserId: 'transport-morgan-fixture',
  })).id;
  vesperId = (await contactStore.upsert({ displayName: 'Vesper', trustLevel: 'trusted' })).id;
  await contactStore.linkChannelIdentity(vesperId, 'companion', PEER_COMPANION_ID);
  rileyId = (await contactStore.upsert({ displayName: 'Riley', trustLevel: 'trusted' })).id;
  // Turn ingress records the room each contact speaks in.
  await contactStore.recordChannelActivity(morganId, 'discord', HUMAN_DM, 'private');
  await contactStore.recordChannelActivity(vesperId, 'companion', COMPANION_DM, 'private');
  await contactStore.recordChannelActivity(rileyId, 'discord', TRUSTED_DM, 'private');
  retriever = new MemoryRetriever(
    memoryStore, embeddings, runtimeConfig(), undefined, contactStore, null, episodicStore, null, true,
  );

  await extractCompanionChat();
  await useMemoryTool(companionTurn('primary'), {
    action: 'write', type: 'semantic', text: ICP_NOTED, sensitivity: 'personal', importance: 0.8,
  });
  await useMemoryTool(reflectionTurn(), {
    action: 'write', type: 'semantic', text: PRIVATE.reflection, sensitivity: 'personal', importance: 0.8,
  });
  await memoryStore.insertMemory(
    storedMemory('mem-about-sibling', PRIVATE.aboutSibling, { channelId: HUMAN_DM }),
    textEmbedding(PRIVATE.aboutSibling),
  );
  await memoryStore.insertMemory(
    storedMemory('mem-lexical-only', PRIVATE.lexicalOnly, { channelId: HUMAN_DM }),
    textEmbedding(PRIVATE.lexicalOnly),
  );
  await memoryStore.insertMemory(
    storedMemory('mem-sourceless', PRIVATE.sourceless, {}),
    textEmbedding(PRIVATE.sourceless),
  );
  await memoryStore.insertMemory(
    { ...storedMemory('mem-emotional', PRIVATE.emotional, { channelId: HUMAN_DM }), type: 'emotional' },
    textEmbedding(PRIVATE.emotional),
  );
  const [shared] = await memoryStore.searchByText(ICP_EXTRACTED, 1);
  await memoryStore.upsertRecentContactShape({
    schemaVersion: 1,
    contactId: vesperId,
    summary: PRIVATE_FACTS.shape,
    sourceMemoryIds: [shared!.id, 'mem-about-sibling'],
    confidenceScore: 0.9,
    noveltyScore: 0.5,
    updatedAt: Date.now(),
    freshUntil: Date.now() + 3_600_000,
  });
  const [morganEntity, vesperEntity] = await Promise.all([morganId, vesperId].map(
    async contactId => await contactStore.getSocialGraphEntityByContactId(contactId),
  ));
  await contactStore.upsertSocialRelationshipEdge({
    sourceEntityId: vesperEntity!.id,
    targetEntityId: morganEntity!.id,
    relationshipType: 'friend',
    directional: false,
    sensitivity: 'personal',
    provenanceRefs: ['memory:mem-about-sibling'],
    evidenceMemoryIds: ['mem-about-sibling'],
    confidence: 0.9,
  });
  const icpEpisodes = [
    { ...episode('ep-icp', ICP_EPISODE, COMPANION_DM, [vesperId]), meaning: PRIVATE_MEANINGS.own },
    // Two days later, so the timeline of the first day comes to it only through their arc.
    {
      ...episode('ep-icp-later', ICP_LATER_EPISODE, COMPANION_DM, [vesperId], [COMPANION_DM], '2026-07-12'),
      meaning: PRIVATE_MEANINGS.linked,
    },
  ];
  for (const { meaning, ...icpEpisode } of icpEpisodes) {
    await episodicStore.createCompanionAuthoredEpisode({
      ...icpEpisode,
      threadId: 'thread:lantern-plans',
      meaning: { text: meaning, recordedAt: '2026-07-11T04:00:00.000Z', source: 'companion_dream_pass' },
    });
  }
  await episodicStore.writeEpisodeArc({
    id: 'arc-icp',
    sourceEpisodeId: 'ep-icp',
    targetEpisodeId: 'ep-icp-later',
    arcKind: 'continuation',
    salience: 0.8,
    confidence: 0.8,
    themes: ['lantern-walk'],
    spanRefs: episode('ep-icp', ICP_EPISODE, COMPANION_DM, [vesperId]).spanRefs,
    artifactRefs: [],
    provenanceRefs: [{ kind: 'session', refId: COMPANION_DM }],
  });
  await episodicStore.createEpisode(episode('ep-private', PRIVATE_EPISODES.own, HUMAN_DM, [morganId, vesperId]));
  await episodicStore.createEpisode(
    episode('ep-merged', PRIVATE_EPISODES.merged, COMPANION_DM, [vesperId], [COMPANION_DM, HUMAN_DM]),
  );
  const embeddingModel = { provider: 'invented-provider', model: 'invented-embedding-model' };
  await new EpisodeSemanticIndexer(episodicStore, embeddings, embeddingModel).runBackfill({ limit: 10 });
  episodeSearch = createHybridEpisodeSearch({
    store: episodicStore,
    embeddingService: embeddings,
    profile: { documentSchema: EPISODE_SEARCH_DOCUMENT_SCHEMA, ...embeddingModel, dimensions: EMBEDDING_DIMS },
  });
});

afterAll(async () => {
  await pool.end();
  await harness?.stop();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

/** What a turn recalls: the active context the agent builds, and a direct retrieval. */
async function recall(input: {
  channelId: string;
  contactId?: string;
  trust: TrustLevel;
  room?: ChannelPrivacy;
  spawnedFrom?: string;
  query?: string;
  selfReflection?: boolean;
  /** Chat entries before this have left the live tail, so their episodes stand in for them. */
  rolledOutBefore?: string;
}): Promise<string[]> {
  const query = input.query ?? QUERY;
  const channelMeta = input.room ? { isDirectMessage: false, privacyLevel: input.room } : { isDirectMessage: true };
  const roomScope: ConversationScope = resolveConversationScopeFromMetadata({
    channelId: input.channelId,
    isDirectMessage: channelMeta.isDirectMessage,
    channelMeta,
    ...(input.room || !input.contactId ? {} : { contact: { contactId: input.contactId } }),
  });
  const conversationScope = input.spawnedFrom
    ? capConversationScopeToCeiling(roomScope, {
      trustLevel: 'primary', channelPrivacy: 'private', sourceChannelId: input.spawnedFrom,
    })
    : roomScope;
  const active = await retriever.refreshActiveMemoryContext({
    contextText: query,
    channelId: input.channelId,
    trustLevel: input.trust,
    channelMeta,
    canonicalContactId: input.contactId,
    conversationScope,
    ...(input.selfReflection ? { callerContext: { accessScope: 'companion_self_reflection' } } : {}),
    ...(input.rolledOutBefore
      ? { rolledOutSessionBoundary: { sessionId: input.channelId, beforeMs: Date.parse(input.rolledOutBefore) } }
      : {}),
  });
  expect(active?.refreshStatus).toBe('ready');
  if (input.selfReflection) return [active!.contextBlock];
  const direct = await retriever.retrieve(
    query,
    input.channelId,
    input.trust,
    channelMeta,
    input.contactId,
    undefined, undefined, undefined, undefined, undefined, undefined,
    conversationScope,
  );
  return [active!.contextBlock, direct];
}

function expectNothingPrivate(output: string): void {
  const material = [PRIVATE, PRIVATE_EPISODES, PRIVATE_FACTS, PRIVATE_MEANINGS].flatMap(texts => Object.values(texts));
  expect(material.filter(text => output.includes(text))).toEqual([]);
}

describe('memories formed in a companion chat', () => {
  it('are stored with the companion DM they came from', async () => {
    const rows = (await pool.query<{ text: string; contact_id: string; provenance_json: PurrMemory['provenance'] }>(
      'SELECT text, contact_id, provenance_json FROM l2_memories WHERE text = ANY($1) ORDER BY text',
      [[ICP_EXTRACTED, ICP_NOTED]],
    )).rows;
    expect(rows).toEqual([
      expect.objectContaining({ text: ICP_NOTED, provenance_json: expect.objectContaining({ sessionId: COMPANION_DM }) }),
      expect.objectContaining({
        text: ICP_EXTRACTED,
        contact_id: vesperId,
        provenance_json: expect.objectContaining({ channelId: COMPANION_DM, sessionId: COMPANION_DM }),
      }),
    ]);
  });
});

describe('recall into a companion DM', () => {
  it.each(['primary', 'trusted', 'regular'] as const)(
    'gives a %s sibling the shared memories and no private human material',
    async (trust) => {
      for (const output of await recall({ channelId: COMPANION_DM, contactId: vesperId, trust })) {
        expect(output).toContain(ICP_EXTRACTED);
        expect(output).toContain(ICP_NOTED);
        expect(output).toContain(ICP_EPISODE);
        expectNothingPrivate(output);
      }
    },
  );

  it('withholds the same material from the memory tool', async () => {
    const context = companionTurn('primary');
    const search = await useMemoryTool(context, { action: 'search', query: 'lantern canal walk', limit: 25 });
    expect(search).toContain(ICP_EXTRACTED);
    expect(search).toContain(ICP_NOTED);
    expectNothingPrivate(search);

    const timeline = await useMemoryTool(context, { action: 'timeline', date: '2026-07-10' });
    expect(timeline).toContain(ICP_EPISODE);
    expectNothingPrivate(timeline);
    const episodes = await useMemoryTool(context, { action: 'episode_search', query: 'lantern walk' });
    expect(episodes).toContain(ICP_EPISODE);
    expectNothingPrivate(episodes);
    for (const episodeId of ['ep-private', 'ep-merged']) {
      expect(await useMemoryTool(context, { action: 'get', episode_id: episodeId })).toContain('not found or not visible');
    }

    expect(await useMemoryTool(context, { action: 'exists', query: 'doubt' })).toContain('no matching memories');
    expect(await useMemoryTool(context, { action: 'census' })).toContain('Visible memories: 2.');
    expectNothingPrivate(await useMemoryTool(context, {
      action: 'shared_background', contact_a: vesperId, contact_b: morganId,
    }));
  });

  // The answer lands in the chat, so the worker's own channel does not decide.
  it('holds a worker to the conversation that spawned it', async () => {
    const workerRecall = async (spawnedFrom: string): Promise<string[]> => {
      const context = workerTurn(spawnedFrom);
      return [
        ...await runWithRequestContext(context, async () => (
          await recall({ channelId: WORKER_CHANNEL, trust: 'regular', room: 'invite_only', spawnedFrom })
        )),
        await useMemoryTool(context, { action: 'search', query: 'lantern canal walk', limit: 25 }),
      ];
    };

    for (const output of await workerRecall(HUMAN_DM)) expect(output).toContain(PRIVATE.reflection);
    // Same channel, same retriever: nor may it see what the first worker left in the cache.
    for (const output of await workerRecall(COMPANION_DM)) expectNothingPrivate(output);
    for (const params of [
      { action: 'timeline', date: '2026-07-10' },
      { action: 'episode_search', query: 'lantern walk' },
    ]) {
      expectNothingPrivate(await useMemoryTool(workerTurn(COMPANION_DM), params));
    }
  });

  // A human can talk to a shard directly, at up to the trust of whoever it was spawned for.
  it('holds a shard to it while the owner talks to the shard', async () => {
    const shardRecall = async (spawnedFrom: string): Promise<string[]> => {
      const context: Partial<CorrelationMetadata> = {
        ...workerTurn(spawnedFrom),
        channelId: SHARD_CHAT,
        sessionId: SHARD_CHAT,
        requesterProvenance: 'human',
        viewerTrustLevel: 'primary',
        viewerChannelPrivacy: 'private',
        viewerIsDirectMessage: true,
        viewerMemorySubjectContactId: morganId,
      };
      return [
        ...await runWithRequestContext(context, async () => (
          await recall({ channelId: SHARD_CHAT, contactId: morganId, trust: 'primary', spawnedFrom })
        )),
        await useMemoryTool(context, { action: 'timeline', date: '2026-07-10' }),
        await useMemoryTool(context, { action: 'episode_search', query: 'lantern walk' }),
        await useMemoryTool(context, { action: 'get', episode_id: 'ep-private' }),
      ];
    };

    for (const output of await shardRecall(HUMAN_DM)) expect(output).toContain(PRIVATE_EPISODES.own);
    for (const output of await shardRecall(COMPANION_DM)) expectNothingPrivate(output);
  });
});

// The dream pass writes a meaning with her whole day in view (2dkv1).
describe('her meaning of a companion-chat episode', () => {
  it('neither shows in the chat nor lets its words find or rank an episode', async () => {
    const asked = 'Who sobbed about divorce papers on the lantern walk?';
    for (const output of await recall({ channelId: COMPANION_DM, contactId: vesperId, trust: 'primary', query: asked })) {
      expect(output).toContain(ICP_EPISODE);
      expect(output).toMatch(/matched: [^)]*lantern/);
      expect(output).not.toMatch(/matched: [^)]*(?:sobbed|divorce|papers)/);
      expect(output).not.toContain('unreviewed');
      expectNothingPrivate(output);
    }
    const context = companionTurn('primary');
    for (const params of [
      { action: 'timeline', date: '2026-07-10' },
      { action: 'episode_search', query: 'lantern walk' },
      { action: 'get', episode_id: 'ep-icp' },
    ]) {
      const output = await useMemoryTool(context, params);
      expect(output).toContain(ICP_EPISODE);
      expect(output).toContain('ep-icp-later');
      expect(output).not.toContain('unreviewed');
      expectNothingPrivate(output);
    }
    expect(await useMemoryTool(context, { action: 'episode_search', query: 'sobbed divorce' }))
      .toContain('No visible canonical episodes matched');
  });

  it('stays out of the episodes that stand in for chat entries no longer shown', async () => {
    const [active] = await recall({
      channelId: COMPANION_DM, contactId: vesperId, trust: 'primary', query: 'Good morning.',
      rolledOutBefore: '2026-07-20T00:00:00.000Z',
    });
    expect(active).toContain(ICP_EPISODE);
    expect(active).toContain(ICP_LATER_EPISODE);
    expectNothingPrivate(active!);
  });

  it('stays out of the sandbox episode search', async () => {
    const sandbox = createMemoryCapabilities({
      llmProvider: {} as never,
      embeddingService: null,
      memoryStore: null,
      episodeSearch,
      sessionManager: {
        isSessionRetiredOrQuarantined: () => false,
        getRetiredLogicalSessionIds: () => new Set<string>(),
      } as never,
      pushEvidence: () => undefined,
    });
    const search = async (query: string): Promise<string[]> => (
      (await runWithRequestContext(companionTurn('primary'), async () => await sandbox.episode_search(query)))
        .results.map(result => JSON.stringify(result))
    );
    const found = await search('lantern walk');
    expect(found.join()).toContain(ICP_EPISODE);
    expectNothingPrivate(found.join());
    expect(await search('sobbed divorce')).toEqual([]);
  });

  // One review channel serves every conversation, so a review for the owner runs first.
  it('reaches her own reflections, but not the nightly review that writes for the chat', async () => {
    const review = async (audience?: string): Promise<string[]> => [
      ...await runWithRequestContext(reflectionTurn(audience), async () => await recall({
        channelId: REFLECTION_CHANNEL, trust: 'primary', selfReflection: true,
        ...(audience ? { spawnedFrom: audience } : {}),
      })),
      await useMemoryTool(reflectionTurn(audience), { action: 'get', episode_id: 'ep-icp' }),
    ];
    const [ownRecall, ownEpisode] = await review();
    expect(ownRecall).toContain(PRIVATE.reflection);
    expect(ownEpisode).toContain(PRIVATE_MEANINGS.own);

    const [recalled, episodeForChat] = await review(COMPANION_DM);
    expect(recalled).toContain(ICP_EXTRACTED);
    expectNothingPrivate(recalled!);
    expect(episodeForChat).toContain(ICP_EPISODE);
    expect(episodeForChat).not.toContain('unreviewed');
    expectNothingPrivate(episodeForChat!);
  });
});

describe('recall into human rooms', () => {
  it('still gives the owner her own episodes and the companion\'s reflections in her DM', async () => {
    for (const output of await recall({ channelId: HUMAN_DM, contactId: morganId, trust: 'primary' })) {
      expect(output).toContain(PRIVATE.reflection);
      expect(output).toContain(PRIVATE_EPISODES.own);
    }
  });

  // What a sibling said belongs to the sibling, as with every other contact.
  it.each([
    ['the owner\'s DM', () => ({ channelId: HUMAN_DM, contactId: morganId, trust: 'primary' as const })],
    ['a trusted contact\'s DM', () => ({ channelId: TRUSTED_DM, contactId: rileyId, trust: 'trusted' as const })],
    ['a public room', () => ({
      channelId: GROUP_ROOM, contactId: morganId, trust: 'public' as const, room: 'public' as const,
    })],
  ])('does not bring a companion chat into %s', async (_name, room) => {
    for (const output of await recall(room())) {
      for (const text of [ICP_EXTRACTED, ICP_NOTED, ICP_EPISODE]) expect(output).not.toContain(text);
    }
  });
});
