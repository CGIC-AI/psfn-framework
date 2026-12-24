import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStaticCredentialVault, envCredential } from '../../../boundary/custody/credential-vault.js';
import type { ContactStorePort } from '../../../core/contacts/contact-store-port.js';
import { createPostgresContactStore } from '../../../core/contacts/postgres-adapter.js';
import type { Contact } from '../../../core/contacts/types.js';
import { SessionManager } from '../../../core/session/manager.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import { PostgresModelUsageStore } from '../../../persistence/postgres/model-usage-store.js';
import { LLMClient } from '../../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../../primitives/llm/provider-runtime.js';
import { EventBus, type EventMap } from '../../../shared/event-bus.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { MemoryExtractor } from '../extraction.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';

// psfn-framework-7gv9e: a companion may know two live contacts with one display
// name (every API key principal defaults to "API Principal"). In a private DM the
// counterpart is fixed by stable identity (the channel binding of the speaking
// principal), so a fact the model attributes to that display name is about the
// counterpart. The same-named roster contact must neither discard it nor take it.

const MODEL_ENDPOINT = 'http://dm-extraction-model.invalid/v1';
const SHARED_NAME = 'API Principal';
const EMBEDDING_DIMS = 64;

let harness: PostgresTestHarness | undefined;
let pool: Pool | undefined;
const tempDirs: string[] = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness();
  const database = await harness.createDatabase();
  pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'dm-same-name-subject-test', allowExitOnIdle: true, max: 6,
  });
});

afterEach(() => vi.unstubAllGlobals());

afterAll(async () => {
  await pool?.end();
  await harness?.stop();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function modelConfig(dataDir: string): SubstrateConfig {
  const roster = { model: 'invented-extraction-model', provider: 'invented-endpoint', maxTokens: 4_096, contextWindow: 128_000 };
  return {
    primaryModel: roster.model, primaryProvider: roster.provider,
    extractionModel: roster.model, extractionProvider: roster.provider,
    primaryMaxTokens: 4_096, extractionMaxTokens: 4_096,
    discordToken: '', discordBotId: '', characterCardPath: '', dataDir, companionDataDir: dataDir,
    workspacePath: dataDir, databasePath: '', sessionMessageLimit: 50, memoryRetrievalLimit: 15,
    extractionInterval: 1, maintenanceIntervalMs: 300_000, defaultContextWindow: 128_000,
    extractionThresholdPct: 30, compactionThresholdPct: 70,
    companionId: 'companion-invented', characterName: 'Lumen',
    modelRoster: { chat: roster, background: roster },
    providerRegistry: { schemaVersion: 1, providers: [{
      id: roster.provider, type: 'generic_openai', enabled: true,
      apiBaseUrl: MODEL_ENDPOINT, apiKeyRef: envCredential('INVENTED_EXTRACTION_ENDPOINT_KEY'),
    }] },
    modelRegistry: { schemaVersion: 1, models: [{
      id: 'invented-extraction', rank: 10, apiKind: 'openai-completions',
      identity: { provider: roster.provider, model: roster.model, source: { type: 'configured' } },
      // Only the extraction lane is served; profile refresh has no model here.
      purposes: [{ purpose: 'extraction', primary: true }],
      capabilities: { maxOutputTokens: 4_096, contextWindow: 128_000 },
    }] },
    credentialVault: createStaticCredentialVault({ INVENTED_EXTRACTION_ENDPOINT_KEY: 'invented-key' }),
  } as unknown as SubstrateConfig;
}

/** Serve one OpenAI-compatible streamed completion; any other URL fails the run. */
function stubModelEndpoint(content: string): string[] {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url !== `${MODEL_ENDPOINT}/chat/completions`) throw new Error(`Unexpected fetch ${url}`);
    const chunk = {
      id: 'chatcmpl-invented',
      choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 900, completion_tokens: 600, total_tokens: 1_500 },
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    });
  }));
  return calls;
}

/** Distinct deterministic vectors, so unrelated facts are never near-duplicates. */
function embed(text: string): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIMS);
  for (let block = 0; block * 32 < EMBEDDING_DIMS; block++) {
    const digest = createHash('sha256').update(`${block}:${text}`).digest();
    for (let index = 0; index < 32 && block * 32 + index < EMBEDDING_DIMS; index++) {
      vector[block * 32 + index] = digest[index]! / 255 - 0.5;
    }
  }
  return vector;
}

type FactShape = 'subject_name' | 'subject_name_and_id' | 'no_tags';

const COUNTERPART_FACTS: ReadonlyArray<[string, FactShape]> = [
  ['is 34 years old', 'subject_name'],
  ['lives in Lisbon', 'subject_name'],
  ['works as a structural engineer', 'subject_name'],
  ['has a grey cat named Pixel', 'subject_name'],
  ['is allergic to peanuts', 'subject_name'],
  ['is allergic to penicillin', 'subject_name'],
  ['plays the cello on weekends', 'subject_name'],
  ['grew up near the coast', 'subject_name'],
  ['runs a half marathon every spring', 'subject_name'],
  ['is learning Japanese', 'subject_name'],
  ['prefers tea over coffee', 'subject_name'],
  ['bakes sourdough bread', 'subject_name'],
  ['collects vintage maps', 'subject_name_and_id'],
  ['volunteers at an animal shelter', 'subject_name_and_id'],
  ['is afraid of heights', 'subject_name_and_id'],
  ['keeps a vegetable garden', 'subject_name_and_id'],
  ['enjoys bouldering', 'no_tags'],
  ['writes short fiction', 'no_tags'],
  ['dislikes loud restaurants', 'no_tags'],
];

function extractionResponse(userEntryId: number, counterpartId: string): string {
  const facts = COUNTERPART_FACTS.map(([predicate, shape]) => {
    const attribution = shape === 'no_tags'
      ? ''
      : `<source_message_ids>${userEntryId}</source_message_ids><source_speaker_name>${SHARED_NAME}</source_speaker_name>`
        + `<subject_name>${SHARED_NAME}</subject_name>`
        + (shape === 'subject_name_and_id' ? `<subject_contact_id>${counterpartId}</subject_contact_id>` : '');
    return `<fact><text>${SHARED_NAME} ${predicate}.</text><type>semantic</type>`
      + `<importance>0.8</importance><confidence>0.95</confidence>${attribution}</fact>`;
  });
  facts.push('<fact><text>Sam, the partner of API Principal, is a nurse.</text><type>semantic</type>'
    + '<importance>0.8</importance><confidence>0.95</confidence>'
    + `<source_message_ids>${userEntryId}</source_message_ids><source_speaker_name>${SHARED_NAME}</source_speaker_name>`
    + '<subject_name>Sam</subject_name></fact>');
  return `<response>\n${facts.join('\n')}\n</response>`;
}

async function sameNamedContacts(contactStore: ContactStorePort): Promise<[Contact, Contact]> {
  const counterpart = await contactStore.upsert({
    displayName: SHARED_NAME, relationshipType: 'friend', trustLevel: 'regular',
    channels: [{ channel: 'api', userId: 'principal-invented-driver', privacyLevel: 'private', firstSeen: '', lastSeen: '' }],
  } as Partial<Contact> & { displayName: string });
  const other = await contactStore.upsert({
    displayName: SHARED_NAME, relationshipType: 'friend', trustLevel: 'regular',
    channels: [{ channel: 'api', userId: 'principal-invented-harness', privacyLevel: 'private', firstSeen: '', lastSeen: '' }],
  } as Partial<Contact> & { displayName: string });
  return [counterpart, other];
}

describe('DM extraction with two live contacts sharing the counterpart display name (7gv9e)', () => {
  it('attributes the principal\'s own facts to the counterpart, never to the same-named contact', async () => {
    if (!pool) throw new Error('Postgres harness is unavailable');
    const dataDir = mkdtempSync(join(tmpdir(), 'psfn-dm-same-name-'));
    tempDirs.push(dataDir);
    const config = modelConfig(dataDir);
    const contactStore = await createPostgresContactStore('postgres://unused', undefined, { pool });
    const memoryStore: MemoryStorePort = await createPostgresMemoryStoreFromPool(pool, EMBEDDING_DIMS);
    const [counterpart, other] = await sameNamedContacts(contactStore);
    expect(counterpart.id).not.toBe(other.id);
    expect((await contactStore.getByChannelIdentity('api', 'principal-invented-driver'))?.id).toBe(counterpart.id);
    expect((await contactStore.listAll()).filter(contact => contact.displayName === SHARED_NAME)).toHaveLength(2);

    const channelId = 'api:soak-dense-invented';
    const sessionStore = new SessionStore(join(dataDir, 'sessions'));
    const sessionManager = new SessionManager(sessionStore, config);
    const author = { authorId: 'principal-invented-driver', authorName: SHARED_NAME, channelVisibility: 'private' };
    const userEntryId = sessionStore.append({
      channelId, role: 'user', timestamp: 1_000, ...author,
      content: 'A bit about me: I am 34, I live in Lisbon and work as a structural engineer. My partner Sam is a nurse. '
        + 'I have a grey cat named Pixel, I am allergic to peanuts and penicillin, I play the cello on weekends, '
        + 'grew up near the coast, run a half marathon every spring, am learning Japanese, prefer tea, bake sourdough, '
        + 'collect vintage maps, volunteer at an animal shelter, am afraid of heights, keep a vegetable garden, '
        + 'love bouldering, write short fiction and dislike loud restaurants.',
    });
    sessionStore.append({
      channelId, role: 'tool', timestamp: 1_100, channelVisibility: 'private',
      content: '{"memories":[]}',
    });
    sessionStore.append({
      channelId, role: 'assistant', timestamp: 1_200, channelVisibility: 'private',
      content: 'Thank you for telling me all of that. I will remember it.',
    });
    sessionStore.append({ channelId, role: 'user', timestamp: 1_300, ...author, content: 'Great, thanks.' });

    const fetchCalls = stubModelEndpoint(extractionResponse(userEntryId, counterpart.id));
    const usageStore = new PostgresModelUsageStore(pool, { companionId: 'companion-invented' });
    const llmClient = new LLMClient(config, {
      runtime: new PiProviderRuntime(undefined, config),
      usageRecorder: usageStore,
    });
    const eventBus = new EventBus();
    const ends: Array<EventMap['memory.extraction.end']> = [];
    eventBus.on('memory.extraction.end', payload => { ends.push(payload); });
    const extractor = new MemoryExtractor(
      llmClient,
      sessionManager,
      memoryStore,
      {
        dims: EMBEDDING_DIMS,
        embed: async text => embed(text),
        embedBatch: async texts => texts.map(embed),
      },
      eventBus,
      { extractionInterval: 1, minImportance: 0, minConfidence: 0, minNovelty: 0, maxWrites: 25 },
      null,
      sessionStore,
      contactStore,
    );

    await extractor.extract(channelId, counterpart.id);

    expect(fetchCalls).toEqual([`${MODEL_ENDPOINT}/chat/completions`]);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      parsedCount: COUNTERPART_FACTS.length + 1,
      acceptedCount: COUNTERPART_FACTS.length + 1,
      rejectedCount: 0,
      rejectionBreakdown: expect.objectContaining({ ambiguous_speaker: 0 }),
    });

    const memories = await memoryStore.getAllActiveMemories(100);
    expect(memories).toHaveLength(COUNTERPART_FACTS.length + 1);
    for (const memory of memories) {
      expect(memory.contactId).toBe(counterpart.id);
      expect(JSON.stringify(memory)).not.toContain(other.id);
    }
    const counterpartMemories = memories.filter(memory => !memory.text.startsWith('Sam'));
    expect(counterpartMemories).toHaveLength(COUNTERPART_FACTS.length);
    for (const memory of counterpartMemories) {
      expect(memory.provenance).toMatchObject({
        subjectContactId: counterpart.id, sourceContactId: counterpart.id, triggerContactId: counterpart.id,
      });
      expect(await memoryStore.getMemorySubjectClassification(memory.id)).toMatchObject({
        subjectClass: 'single_contact', subjectContactIds: [counterpart.id],
      });
    }
    // The partner is a third party with no contact: kept, owned by the source,
    // and not bound to either same-named principal.
    const partner = memories.find(memory => memory.text.startsWith('Sam'));
    expect(partner?.provenance).toMatchObject({ subjectName: 'Sam', sourceContactId: counterpart.id });
    expect(partner?.provenance?.subjectContactId).toBeUndefined();
    expect(await memoryStore.getMemoriesByContact(other.id, 100)).toEqual([]);
  });
});
