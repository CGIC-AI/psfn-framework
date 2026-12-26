import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { AgentToolResult } from '../../boundary/pi-agent/index.js';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../../core/agent/tool-surface/descriptions.js';
import type { TurnID } from '../../shared/contracts/runtime.js';
import { FakeEpisodicPool } from '../../test-support/fake-postgres-episodic-pool.js';
import { sessionEntryReader } from '../../test-support/session-entry-reader.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { PostgresEpisodicStore } from './episodic/postgres-store.js';
import { createMemoryTool, type MemoryToolOptions } from './tools.js';
import type { MemoryStorePort } from './memory-store-port.js';
import type { MemoryWriter } from './writer.js';

const CHANNEL_ID = 'api:episode-tool';
const TURN_ID = '00000000-0000-7000-a000-000000000001' as TurnID;

function resultText(result: AgentToolResult<{ isError?: boolean }>): string {
  return result.content
    .filter(item => item.type === 'text')
    .map(item => item.text)
    .join('\n');
}

function sessionEntry(): SessionEntry {
  return {
    id: 1,
    channelId: CHANNEL_ID,
    role: 'user',
    content: 'Journal-current episode evidence.',
    timestamp: Date.UTC(2026, 6, 18, 12),
    metadata: buildSessionMetadataWithTurn(undefined, {
      turnId: TURN_ID,
      requestId: 'request-episode-tool',
      role: 'user',
    }),
  };
}

describe('memory action=get', () => {
  it('publishes the rich catalog contract and expands an exact episode id', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    await store.createCompanionAuthoredEpisode({
      id: 'episode-tool-id',
      title: 'A precise remembered exchange',
      landmark: 'The exchange that should be drilled into by id.',
      startedAt: '2026-07-18T12:00:00.000Z',
      endedAt: '2026-07-18T12:00:00.000Z',
      threadId: 'thread:episode-tool',
      channelId: CHANNEL_ID,
      participantContactIds: ['contact:current'],
      salience: { score: 0.8 },
      affect: { labels: ['focused'] },
      themes: ['precision'],
      spanRefs: [{
        spanId: 'span-episode-tool',
        sessionId: 'session:episode-tool',
        startTurnId: TURN_ID,
        endTurnId: TURN_ID,
      }],
      artifactRefs: [],
      provenanceRefs: [],
    });
    const sessionReader = sessionEntryReader([sessionEntry()]);
    const readLines = vi.spyOn(sessionReader, 'getEntriesInRange');
    const tool = createMemoryTool(
      {} as MemoryWriter,
      {} as MemoryStorePort,
      {
        episodicStore: store,
        sessionReader,
      },
    );

    const schema = tool.parameters as {
      properties: {
        action: { enum: string[] };
        episode_id: { description: string };
      };
    };
    expect(schema.properties.action.enum).toContain('get');
    expect(schema.properties.episode_id.description).toContain('Exact episode ID');
    expect(tool.description).toBe(CANONICAL_TOOL_SURFACE_DESCRIPTIONS.memory);
    expect(tool.description).toContain('action=get');
    expect(tool.description).toContain('journal-current source turns');

    const result = await tool.execute('memory-get-call', {
      action: 'get',
      episode_id: 'episode-tool-id',
      channel_id: CHANNEL_ID,
      trust_level: 'trusted',
      channel_visibility: 'private',
    });

    expect(resultText(result)).toContain('A precise remembered exchange');
    expect(resultText(result)).toContain('Journal-current episode evidence.');
    expect(readLines).toHaveBeenCalledWith('session:episode-tool', 1, 1);
  });

  it('ignores a model-supplied foreign channel_id and refuses cross-channel verbatim drill-down', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    const PRIVATE_CHANNEL = 'api:private-room';
    const PRIVATE_TURN = '00000000-0000-7000-a000-000000000099' as TurnID;
    await store.createCompanionAuthoredEpisode({
      id: 'private-episode-id',
      title: 'A confidential exchange in another channel',
      landmark: 'The private exchange that must not leak cross-channel.',
      startedAt: '2026-07-18T12:00:00.000Z',
      endedAt: '2026-07-18T12:00:00.000Z',
      threadId: 'thread:private-room',
      channelId: PRIVATE_CHANNEL,
      participantContactIds: ['contact:insider'],
      salience: { score: 0.9 },
      affect: { labels: ['tense'] },
      themes: ['secrecy'],
      spanRefs: [{
        spanId: 'span-private',
        sessionId: 'session:private-room',
        startTurnId: PRIVATE_TURN,
        endTurnId: PRIVATE_TURN,
      }],
      artifactRefs: [],
      provenanceRefs: [],
    });
    const sessionReader = sessionEntryReader([{
      id: 1,
      channelId: PRIVATE_CHANNEL,
      role: 'user' as const,
      content: 'CROSS CHANNEL SECRET transcript body.',
      timestamp: Date.UTC(2026, 6, 18, 12),
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: PRIVATE_TURN,
        requestId: 'request-private',
        role: 'user',
      }),
    }]);
    const tool = createMemoryTool({} as MemoryWriter, {} as MemoryStorePort, {
      episodicStore: store,
      sessionReader,
    });

    // A low-trust viewer in a DIFFERENT channel, under prompt injection, tries to
    // drill into the private channel's episode by passing channel_id explicitly.
    // The runtime request context is the authorization authority; the model args
    // must be ignored.
    const result = await runWithRequestContext(
      {
        channelId: 'api:viewer-room',
        viewerTrustLevel: 'public',
        viewerChannelPrivacy: 'public',
      },
      () => tool.execute('memory-get-exploit', {
        action: 'get',
        episode_id: 'private-episode-id',
        channel_id: PRIVATE_CHANNEL,
        trust_level: 'primary',
        channel_visibility: 'private',
      }),
    );

    const text = resultText(result);
    expect(text).toContain('Episode not found or not visible');
    expect(text).not.toContain('CROSS CHANNEL SECRET');
    expect(text).not.toContain('A confidential exchange in another channel');
  });

  it('requires an episode id and configured drill-down authorities', async () => {
    const unconfigured = createMemoryTool({} as MemoryWriter, {} as MemoryStorePort);
    const missingAuthorities = await unconfigured.execute('memory-get-unconfigured', {
      action: 'get',
      episode_id: 'episode-id',
    });
    expect(resultText(missingAuthorities)).toContain(
      'episodic store and session reader are required',
    );

    const configured = createMemoryTool({} as MemoryWriter, {} as MemoryStorePort, {
      episodicStore: {} as NonNullable<MemoryToolOptions['episodicStore']>,
      sessionReader: sessionEntryReader([]),
    });
    const missingId = await configured.execute('memory-get-missing-id', {
      action: 'get',
    });
    expect(resultText(missingId)).toContain('episode_id is required');
  });

  function memoryStoreStub(
    byId: (bareId: string) => unknown,
  ): MemoryStorePort {
    return { getById: vi.fn(async (id: string) => byId(id)) } as unknown as MemoryStorePort;
  }

  function visibleMemory(id: string): unknown {
    return {
      id,
      text: 'The model just wrote this episodic memory.',
      type: 'episodic',
      importance: 0.5,
      confidence: 0.8,
      tags: [],
      sensitivity: 'personal',
      deletedAt: null,
      supersededBy: null,
      consentFlags: [],
      sourceRef: undefined,
      provenance: undefined,
      createdAt: '2026-07-18T12:00:00.000Z',
    };
  }

  it('names a memory id mistaken for an episode id instead of answering not-found', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    const memoryIds = new Set(['01a04a17-1988-715a-ab3c-216cd8eabf1b', '01a0a361-5610-766d-8de4-157a8f093af9']);
    const getById = vi.fn(async (id: string) => (memoryIds.has(id) ? visibleMemory(id) : null));
    const tool = createMemoryTool(
      {} as MemoryWriter,
      memoryStoreStub(getById),
      { episodicStore: store, sessionReader: sessionEntryReader([]) } as MemoryToolOptions,
    );

    // The three shapes a model was observed trying, in order, after writing an episodic memory.
    // The diagnosis only fires because the id resolves to a memory the caller can already see;
    // for a public trusted viewer the personal-sensitivity memory passes the access policy.
    for (const episodeId of [
      '01a04a17-1988-715a-ab3c-216cd8eabf1b',
      '01a04a17',
      'memory:01a0a361-5610-766d-8de4-157a8f093af9',
    ]) {
      const result = await tool.execute('memory-get-memory-id', {
        action: 'get',
        episode_id: episodeId,
        channel_id: CHANNEL_ID,
        trust_level: 'trusted',
        channel_visibility: 'private',
      });
      const text = resultText(result);
      if (episodeId === '01a04a17') {
        // Truncated past recognition: no shape claim to make, so the unified answer stands.
        expect(text).toContain('Episode not found or not visible');
        expect(text).not.toContain('memory id');
        continue;
      }
      expect(text).toContain(`no episode has the id "${episodeId}"`);
      expect(text).toContain('memory id');
      expect(text).toContain('action=episode_search');
      expect(text).not.toContain('Episode not found or not visible');
    }
    // The bare and `memory:`-prefixed ids both reached the memory store without the prefix.
    expect(getById.mock.calls.map(call => call[0])).toEqual([
      '01a04a17-1988-715a-ab3c-216cd8eabf1b',
      '01a0a361-5610-766d-8de4-157a8f093af9',
    ]);
  });

  it('keeps the unified not-found answer for an episode-shaped id the store does not hold', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    const getEpisode = vi.spyOn(store, 'getEpisode');
    const getById = vi.fn(async () => null);
    const tool = createMemoryTool(
      {} as MemoryWriter,
      memoryStoreStub(getById),
      { episodicStore: store, sessionReader: sessionEntryReader([]) } as MemoryToolOptions,
    );

    const result = await tool.execute('memory-get-episode-miss', {
      action: 'get',
      episode_id: 'episode:4c47e58ee4944e457c48af55',
      channel_id: CHANNEL_ID,
      trust_level: 'trusted',
      channel_visibility: 'private',
    });

    expect(resultText(result)).toContain('Episode not found or not visible: episode:4c47e58ee4944e457c48af55');
    expect(resultText(result)).not.toContain('memory id');
    expect(getById).not.toHaveBeenCalled();
    expect(getEpisode).toHaveBeenCalledTimes(1);
  });

  it('keeps the unified answer for a missing UUID, byte-identical to a withheld UUID episode', async () => {
    // Codex review (PR #689): absent and inaccessible UUID episodes must stay
    // indistinguishable — the diagnosis may not act as an existence oracle.
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    const withheldUuid = '01a04a17-1988-715a-ab3c-216cd8eabf1b';
    await store.createCompanionAuthoredEpisode({
      id: withheldUuid,
      title: 'A companion-authored episode withheld from the public viewer',
      landmark: 'Exists only behind a private-channel visibility boundary.',
      startedAt: '2026-07-18T12:00:00.000Z',
      endedAt: '2026-07-18T12:00:00.000Z',
      threadId: 'thread:episode-uuid-withheld',
      channelId: CHANNEL_ID,
      participantContactIds: ['contact:current'],
      salience: { score: 0.8 },
      affect: { labels: ['focused'] },
      themes: ['precision'],
      spanRefs: [{
        spanId: 'span-episode-uuid-withheld',
        sessionId: 'session:episode-uuid-withheld',
        startTurnId: TURN_ID,
        endTurnId: TURN_ID,
      }],
      artifactRefs: [],
      provenanceRefs: [],
    });
    const tool = createMemoryTool(
      {} as MemoryWriter,
      memoryStoreStub(async () => null),
      { episodicStore: store, sessionReader: sessionEntryReader([]) } as MemoryToolOptions,
    );

    const missing = await tool.execute('memory-get-missing-uuid', {
      action: 'get',
      episode_id: '01a04a17-1988-715a-ab3c-216cd8eabf1b',
      channel_id: 'api:episode-tool-public',
      trust_level: 'public',
      channel_visibility: 'public',
    });
    const withheld = await tool.execute('memory-get-withheld-uuid', {
      action: 'get',
      episode_id: withheldUuid,
      channel_id: 'api:episode-tool-public',
      trust_level: 'public',
      channel_visibility: 'public',
    });

    const missingText = resultText(missing);
    expect(missingText).toContain('Episode not found or not visible');
    expect(missingText).not.toContain('memory id');
    expect(missingText).toBe(resultText(withheld));
  });

  it('keeps the unified answer when the id matches only a memory the caller cannot see', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    const intimateMemory = visibleMemory('01a04a17-1988-715a-ab3c-216cd8eabf1b') as {
      sensitivity: string;
    };
    intimateMemory.sensitivity = 'intimate';
    const tool = createMemoryTool(
      {} as MemoryWriter,
      memoryStoreStub(async id => (id === '01a04a17-1988-715a-ab3c-216cd8eabf1b' ? intimateMemory : null)),
      { episodicStore: store, sessionReader: sessionEntryReader([]) } as MemoryToolOptions,
    );

    // The intimate memory exists, but a public viewer must not learn that from a get miss:
    // absent and withheld stay indistinguishable.
    const result = await tool.execute('memory-get-withheld-memory-id', {
      action: 'get',
      episode_id: '01a04a17-1988-715a-ab3c-216cd8eabf1b',
      channel_id: 'api:episode-tool-public',
      trust_level: 'public',
      channel_visibility: 'public',
    });

    const text = resultText(result);
    expect(text).toContain('Episode not found or not visible');
    expect(text).not.toContain('memory id');
  });

  it('still resolves a real episode whose id happens to be a UUID', async () => {
    const uuid = '01a04a17-1988-715a-ab3c-216cd8eabf1b';
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-07-18T12:00:00.000Z') },
    );
    await store.createCompanionAuthoredEpisode({
      id: uuid,
      title: 'A companion-authored episode with a UUID id',
      landmark: 'Store before shape, so this id still drills down.',
      startedAt: '2026-07-18T12:00:00.000Z',
      endedAt: '2026-07-18T12:00:00.000Z',
      threadId: 'thread:episode-uuid',
      channelId: CHANNEL_ID,
      participantContactIds: ['contact:current'],
      salience: { score: 0.8 },
      affect: { labels: ['focused'] },
      themes: ['precision'],
      spanRefs: [{
        spanId: 'span-episode-uuid',
        sessionId: 'session:episode-uuid',
        startTurnId: TURN_ID,
        endTurnId: TURN_ID,
      }],
      artifactRefs: [],
      provenanceRefs: [],
    });
    const tool = createMemoryTool(
      {} as MemoryWriter,
      memoryStoreStub(async () => null),
      { episodicStore: store, sessionReader: sessionEntryReader([]) } as MemoryToolOptions,
    );

    const result = await tool.execute('memory-get-uuid-episode', {
      action: 'get',
      episode_id: uuid,
      channel_id: CHANNEL_ID,
      trust_level: 'trusted',
      channel_visibility: 'private',
    });

    expect(resultText(result)).toContain('A companion-authored episode with a UUID id');
    expect(resultText(result)).not.toContain('memory id');
  });

});
