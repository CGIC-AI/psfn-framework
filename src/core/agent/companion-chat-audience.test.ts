import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { Agent } from '../../boundary/pi-agent/index.js';
import { CoreMemoryStore } from '../../faculties/core-memory/store.js';
import { WikiRetrievalService } from '../../faculties/wiki/retrieval.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import type { ActiveConcern } from '../../shared/contracts/intention-contracts.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { isWithheldFromCompanionDm } from '../../system/trust/policy.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { PromptComposer } from '../identity/prompt-composer.js';
import { PromptLayerStore } from '../identity/prompt-store.js';
import type { ConversationScope } from '../session/conversation-scope.js';
import { canViewerSeeReflectionTemplate } from '../scheduler/schedule-visibility.js';
import { SessionManager } from '../session/manager.js';
import { SubstrateAgent } from './substrate-agent.js';

// What a companion chat may show, and what a turn that writes for one may
// show, over every source of the prompt. A new prompt source gets a row here.

const COMPANION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SIBLING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAT = `companion-dm:${COMPANION_ID}:${SIBLING_ID}`;
const HUMAN_DM = 'discord:100000000000000001';
const REVIEW = 'internal:reflection:sleeptime-review';
const OUTREACH = 'internal:social-outreach:contact-sibling';

/**
 * Per source: words from a human's private conversation, and what the companion
 * chat itself may show. `chatOnly` marks what an internal turn has no way to
 * see, because it is bound to no contact.
 */
const SOURCES: Record<string, { private: string; own?: string; chatOnly?: true }> = {
  'values journal': { private: 'VALUES the lighthouse ledger taught me patience' },
  'core memory block': { private: 'BLOCK the lighthouse ledger is hidden', own: 'BLOCK we compare comet photos' },
  'recalled memory': { private: 'MEMORY the lighthouse ledger is in debt', own: 'MEMORY the sibling likes comets' },
  biography: { private: 'BIOGRAPHY owns the lighthouse ledger', own: 'BIOGRAPHY collects comet photos' },
  'wiki page': { private: 'WIKI page about the lighthouse ledger' },
  'open thread': { private: 'THREAD ask about the lighthouse ledger', own: 'THREAD ask about the comet photo', chatOnly: true },
  'thread count': { private: 'THREADS counted 2', own: 'THREADS counted 1', chatOnly: true },
  'scratchpad note': { private: 'NOTE lighthouse ledger page nine', own: 'NOTE send the comet photo' },
  'scratchpad note without a source': { private: 'NOTE older lighthouse ledger remark' },
  'emotion appraisal': { private: 'APPRAISAL grief over the lighthouse ledger', own: 'APPRAISAL joy over the comet photo' },
  'remembered place': { private: 'STANDING in Bedroom of the ledger keeper' },
  'place she is in': { private: 'Here: Quiet twin of the ledger room' },
};

const PLACES = {
  schemaVersion: 1,
  sites: [
    { siteId: 'site.home', displayName: 'Home', kind: 'physical' },
    { siteId: 'site.mind', displayName: 'Mindspace', kind: 'virtual' },
  ],
  places: [
    { placeId: 'place.room', siteId: 'site.home', displayName: 'Bedroom of the ledger keeper', kind: 'physical', affordances: [] },
    {
      placeId: 'place.twin', siteId: 'site.mind', displayName: 'Quiet twin of the ledger room',
      kind: 'virtual', mirrorsPlaceId: 'place.room', affordances: [],
    },
  ],
};

const chatModel = { provider: 'openrouter', model: 'test/chat', maxTokens: 1024, contextWindow: 128_000 };
let dataDir: string;
let agent: SubstrateAgent;
let siblingContactId: string;
let prompt = '';
/** What a tool call of the turn would decide; `schedule` runs in the same request context. */
let mayListTemplates = false;
const promptSpy = vi.spyOn(Agent.prototype, 'prompt').mockImplementation(async function (this: Agent, input: unknown) {
  prompt = [this.state.systemPrompt, JSON.stringify(this.state.messages), JSON.stringify(input)].join('\n');
  mayListTemplates = canViewerSeeReflectionTemplate('evening');
  this.state.messages.push(fromAny({
    role: 'assistant', content: [{ type: 'text', text: 'Noted.' }], api: '', provider: '', model: '',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: Date.now(),
  }));
});

function source(name: string): { private: string; own?: string; chatOnly?: true } {
  const entry = SOURCES[name];
  if (!entry) throw new Error(`Unknown prompt source ${name}`);
  return entry;
}

/** The lines a scope-aware recall lane renders, judged by the same rule it uses. */
function scopedLines(name: string, scope: ConversationScope | undefined): string {
  const audience = scope?.audienceChannelId ?? scope?.channelId;
  return [
    ...(isWithheldFromCompanionDm(audience, { channelId: HUMAN_DM }) ? [] : [source(name).private]),
    ...(isWithheldFromCompanionDm(audience, { channelId: CHAT }) ? [] : [source(name).own]),
  ].join('\n');
}

function concern(overrides: Partial<ActiveConcern>): ActiveConcern {
  return fromPartial({
    id: 'concern', priority: 'high', source: 'agent', status: 'active', salience: 0.9, sensitivity: 'personal',
    owner: 'companion', evidenceRefs: [], resolutionEvidenceRefs: [], contactId: siblingContactId,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...overrides,
  });
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'psfn-chat-audience-'));
  const config: SubstrateConfig = fromPartial({
    companionId: COMPANION_ID, companionName: 'Companion', characterName: 'Companion', dataDir,
    primaryProvider: chatModel.provider, primaryModel: chatModel.model, primaryMaxTokens: 1024,
    defaultContextWindow: 128_000, sessionMessageLimit: 30, compactionThresholdPct: 80,
    activeMemory: { retrievalMode: 'background' },
    modelRoster: { chat: chatModel },
    modelRegistry: {
      schemaVersion: 1,
      models: [{
        id: 'chat', rank: 1,
        identity: { provider: chatModel.provider, model: chatModel.model, source: { type: 'openrouter' } },
        purposes: [{ purpose: 'chat', primary: true }],
        capabilities: { contextWindow: 128_000, maxOutputTokens: 1024 },
      }],
    },
  });
  const sessions = new SessionManager(new SessionStore(dataDir), config);
  const contacts = (await createTestPostgresContactStore('sibling-transport')).store;
  // At primary trust: the rule holds whatever trust the other companion has.
  siblingContactId = (await contacts.upsert({
    displayName: 'Sibling', trustLevel: 'primary', discordUserId: 'sibling-transport',
  })).id;
  await contacts.linkChannelIdentity(siblingContactId, 'companion', SIBLING_ID);
  await contacts.setMachineIntelligence(siblingContactId, true);

  const coreMemory = new CoreMemoryStore(join(dataDir, 'core-memory.json'));
  for (const [channelId, text] of [
    [CHAT, source('core memory block').own!],
    [REVIEW, source('core memory block').private],
    [OUTREACH, source('core memory block').private],
    [HUMAN_DM, source('core memory block').private],
  ] as const) {
    coreMemory.replace('human', text, { scope: channelId });
  }
  sessions.setCoreMemoryProvider(coreMemory);

  agent = new SubstrateAgent(
    new EventBus(),
    { stream: vi.fn(), complete: vi.fn() } as never,
    sessions,
    'You are Companion.',
    config,
    { backgroundWorkDisabled: true, placesRegistryConfig: fromAny(PLACES) },
  );
  agent.contactStore = contacts;

  const layers = new PromptLayerStore(join(dataDir, 'layers.json'), join(dataDir, 'layers-history.jsonl'));
  layers.create({
    type: 'runtime',
    name: 'Everything the runtime offers',
    content: [
      '{{runtime_concerns_top_lines}}',
      'THREADS counted {{runtime_internal_state_attention_active_concern_count}}',
      'STANDING in {{runtime_situated_location_label}}',
      '{{runtime_emotion_appraisal_recent_lines}}',
    ].join('\n'),
  });
  agent.promptComposer = new PromptComposer(layers, undefined, undefined, {
    enableConstitution: true,
    companionValuesLayerProvider: () => ({
      content: source('values journal').private, provenanceRefs: [], historyVersions: [], entryIds: [],
    }),
  });

  const activeMemory = (request: { channelId: string; conversationScope?: ConversationScope }) => ({
    key: request.channelId, channelId: request.channelId, refreshStatus: 'ready', versionPointer: 'v1', selectedMemoryIds: [],
    contextBlock: scopedLines('recalled memory', request.conversationScope), generatedAt: Date.now(),
  });
  agent.memoryProvider = fromAny({
    getActiveMemoryContext: activeMemory,
    refreshActiveMemoryContext: async (request: { channelId: string }) => activeMemory(request),
    projectBiographicalContext: async ({ conversationScope }: { conversationScope: ConversationScope }) => ({
      promptSection: scopedLines('biography', conversationScope),
      admittedClaimIds: ['claim'], withheldCount: 0,
      disclosureSources: [{ ref: 'biographical:claim', permittedDestinations: [] }],
    }),
    retrieve: async () => '',
  });

  agent.wikiRetrieval = new WikiRetrievalService(fromAny({
    getSettings: () => ({
      enabled: true, chatTokenCap: 1000, groupTokenCap: 1000, focusTokenCap: 1000,
      similarityThreshold: 0.1, groupSimilarityThreshold: 0.1,
    }),
    embedding: { embed: async () => new Float32Array([1]), embedBatch: async () => [new Float32Array([1])], dims: 1 },
    projection: {
      search: async () => [{
        documentId: 'doc', title: 'Page', path: 'documents/doc.md', sourceClass: 'companion_authored_note',
        sensitivity: 'public', scope: 'personal', chunkIndex: 0, chunkText: source('wiki page').private, score: 0.9,
      }],
    },
  }));

  const threads = (): ActiveConcern[] => [
    concern({ id: 'private', text: source('open thread').private }),
    concern({
      id: 'own', text: source('open thread').own!, source: 'appraisal',
      originIcpRootInitiationId: '99999999-9999-4999-8999-999999999999',
    }),
  ];
  agent.activeConcernProvider = { getActiveConcerns: threads };
  agent.scratchpadProvider = {
    listScratchpadEntries: () => ([
      [source('scratchpad note').private, { scope: 'conversation', channelId: HUMAN_DM }],
      [source('scratchpad note').private, { scope: 'conversation', channelId: REVIEW }],
      [source('scratchpad note').private, { scope: 'conversation', channelId: OUTREACH }],
      [source('scratchpad note').own!, { scope: 'conversation', channelId: CHAT }],
      [source('scratchpad note without a source').private, { scope: 'unknown' }],
    ] as const).map(([content, provenance], index) => ({
      id: String(index), content, provenance, createdAt: Date.now(), updatedAt: Date.now(),
    })),
  };

  const selfModel = fromAny<{ emotionSelfModelRuntime: Record<string, unknown> }, unknown>(agent).emotionSelfModelRuntime;
  selfModel.getEmotionAppraisalChain = (sessionId: string) => [{
    timestamp: Date.now(), trigger: 'periodic',
    summary: sessionId.startsWith(CHAT) ? source('emotion appraisal').own : source('emotion appraisal').private,
  }];
});

afterAll(() => {
  promptSpy.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

let nextId = 0;
async function promptOf(message: Partial<SubstrateMessage>): Promise<string> {
  const turn = (): SubstrateMessage => ({
    id: `turn-${nextId += 1}`, channelId: REVIEW, channelType: 'terminal', authorId: 'scheduler', authorName: 'Scheduler',
    content: 'Go on.', timestamp: new Date(), ...message,
  });
  // The first turn warms the caches that a turn reads without waiting.
  await agent.handleMessage(turn());
  await new Promise(resolve => setTimeout(resolve, 20));
  await agent.handleMessage(turn());
  return prompt;
}

/** She is in a physical room; a satellite turn put her there. */
async function standInTheRoom(): Promise<void> {
  await agent.handleMessage(fromPartial({
    id: 'satellite-turn', channelId: 'api:satellite', channelType: 'api', authorId: 'keeper', authorName: 'Keeper',
    content: 'Hello', timestamp: new Date(), isDirectMessage: true,
    routing: {
      source: 'api',
      satellite: {
        satelliteId: 'satellite', satelliteDisplayName: 'Satellite', endpointId: 'endpoint', endpointDisplayName: 'Endpoint',
        placeId: 'place.room', telemetryScopes: [], capabilities: { effective: [], policyDenied: [] },
      },
    },
  }));
}

function shown(text: string, pick: 'private' | 'own'): string[] {
  return Object.entries(SOURCES)
    .filter(([, entry]) => entry[pick] !== undefined && text.includes(entry[pick]!))
    .map(([name]) => name);
}

const inChat: Partial<SubstrateMessage> = {
  channelId: CHAT, channelType: 'companion', authorId: SIBLING_ID, authorName: 'Sibling', isDirectMessage: true,
  routing: { source: 'companion', authorIsMachineIntelligence: true },
};
const nightlyReview = (audienceChannelId?: string): Partial<SubstrateMessage> => ({
  channelId: REVIEW, authorId: 'scheduler', routing: audienceChannelId ? { audienceChannelId } : {},
});
const outreachTurn = (audienceChannelId?: string): Partial<SubstrateMessage> => ({
  channelId: OUTREACH, authorId: 'system:social-outreach',
  routing: { source: 'terminal', privateTurnTrigger: true, ...(audienceChannelId ? { audienceChannelId } : {}) },
});

describe('what a companion chat may show, and a turn that writes for one', () => {
  beforeAll(standInTheRoom);

  const own = Object.entries(SOURCES).filter(([, entry]) => entry.own !== undefined);

  it('shows the chat itself its own material and nothing from a private conversation', async () => {
    const text = await promptOf(inChat);
    expect(shown(text, 'private')).toEqual([]);
    expect(shown(text, 'own')).toEqual(own.map(([name]) => name));
  });

  it.each([
    ['the nightly review', nightlyReview],
    ['the turn that writes a message', outreachTurn],
  ])('shows %s the same, also right after one for a human conversation', async (_name, turn) => {
    expect(shown(await promptOf(turn()), 'private')).toEqual(Object.keys(SOURCES));
    const text = await promptOf(turn(CHAT));
    expect(shown(text, 'private')).toEqual([]);
    expect(shown(text, 'own')).toEqual(own.filter(([, entry]) => !entry.chatOnly).map(([name]) => name));
  });

  it('leaves the same turns for a human conversation as they were', async () => {
    for (const turn of [nightlyReview, outreachTurn]) {
      expect(shown(await promptOf(turn()), 'private')).toEqual(Object.keys(SOURCES));
    }
  });
});

describe('reflection templates in the tools of a turn', () => {
  it.each([
    ['her own reflection', nightlyReview(), true],
    ['her free time', { channelId: 'internal:free-time:evening', authorId: 'scheduler' }, true],
    ['the nightly review of the chat', nightlyReview(CHAT), false],
    ['the turn that writes a message for the chat', outreachTurn(CHAT), false],
    ['the chat itself', inChat, false],
  ])('%s', async (_name, turn, expected) => {
    await promptOf(turn);
    expect(mayListTemplates).toBe(expected);
  });
});

describe('who may name the audience of a turn', () => {
  it('ignores the field on every channel that is not internal', async () => {
    const human: Partial<SubstrateMessage> = {
      channelId: 'api:owner', channelType: 'api', authorId: 'keeper', authorName: 'Keeper', isDirectMessage: true,
    };
    const plain = shown(await promptOf({ ...human, routing: { source: 'api' } }), 'private');
    expect(shown(await promptOf({ ...human, routing: { source: 'api', audienceChannelId: CHAT } }), 'private')).toEqual(plain);
  });

  it('ignores an audience that is not a companion chat, so the field can only narrow', async () => {
    const plain = shown(await promptOf(nightlyReview()), 'private');
    expect(shown(await promptOf(nightlyReview('api:owner')), 'private')).toEqual(plain);
    expect(shown(await promptOf({ ...inChat, routing: { ...inChat.routing, audienceChannelId: 'api:owner' } }), 'private')).toEqual([]);
  });
});
