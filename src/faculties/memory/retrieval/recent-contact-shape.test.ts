import { describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';

import { createGroupConversationScope } from '../../../core/session/conversation-scope.js';
import type { MemoryStorePort, RecentContactShapeArtifact } from '../memory-store-port.js';
import { classifyMemorySubject } from '../subject-classification.js';
import type { PurrMemory } from '../types.js';
import { resolveRecentContactShapeAccess } from './access-context.js';

const NOW = Date.parse('2026-08-10T12:00:00.000Z');

function source(id: string, contactId = 'contact-1'): PurrMemory {
  return fromPartial<PurrMemory>({
    id,
    text: 'live authorized source',
    type: 'semantic',
    confidence: 0.9,
    sensitivity: 'personal',
    sourceRef: `memory:${id}`,
    sourceType: 'conversation',
    tags: [],
    contactId,
    provenance: { channelId: 'dm:contact-1', subjectContactId: contactId },
    consentFlags: { allowRecall: true },
  });
}

function shape(overrides: Partial<RecentContactShapeArtifact> = {}): RecentContactShapeArtifact {
  return {
    schemaVersion: 1,
    contactId: 'contact-1',
    summary: 'A recent, bounded impression.',
    sourceMemoryIds: ['memory-1'],
    confidenceScore: 0.9,
    noveltyScore: 0.4,
    updatedAt: NOW - 1_000,
    freshUntil: NOW + 1_000,
    ...overrides,
  };
}

function store(memories: readonly PurrMemory[]): MemoryStorePort {
  return fromPartial<MemoryStorePort>({
    getById: async (id: string) => memories.find(memory => memory.id === id),
    getMemorySubjectClassifications: async (ids: readonly string[]) => new Map(
      memories.filter(memory => ids.includes(memory.id)).map(memory => [
        memory.id,
        classifyMemorySubject(memory, {
          memoryRevision: 1,
          now: NOW,
          validSubjectContactIds: new Set(['contact-1', 'contact-2']),
        }),
      ]),
    ),
  });
}

const options = {
  trustLevel: 'primary' as const,
  channelPrivacy: 'private' as const,
  broadcast: false,
  channelMeta: { isDirectMessage: true },
  canonicalContactId: 'contact-1',
};

describe('Recent Contact Shape access', () => {
  it('admits only a fresh shape whose complete live source set is authorized', async () => {
    const result = await resolveRecentContactShapeAccess({
      memoryStore: store([source('memory-1')]),
      sessionQuarantineFilter: null,
      recentContactShape: shape(),
      options,
      now: NOW,
    });

    expect(result.recentContactShape?.summary).toBe('A recent, bounded impression.');
    expect(result.withheldSourceMemoryIds).toEqual([]);
  });

  it('asks once for the subjects of all sources', async () => {
    const sourceMemoryIds = Array.from({ length: 16 }, (_, index) => `memory-${index}`);
    const memoryStore = store(sourceMemoryIds.map(id => source(id)));
    const classifications = vi.spyOn(memoryStore, 'getMemorySubjectClassifications');
    const result = await resolveRecentContactShapeAccess({
      memoryStore,
      sessionQuarantineFilter: null,
      recentContactShape: shape({ sourceMemoryIds }),
      options,
      now: NOW,
    });

    expect(result.recentContactShape?.sourceMemoryIds).toEqual(sourceMemoryIds);
    expect(classifications).toHaveBeenCalledExactlyOnceWith(sourceMemoryIds);
  });

  it.each([
    ['expired', shape({ freshUntil: NOW })],
    ['missing source', shape({ sourceMemoryIds: ['missing'] })],
    ['empty source set', shape({ sourceMemoryIds: [] })],
  ])('withholds an %s shape instead of treating prose as profile authority', async (_name, value) => {
    const result = await resolveRecentContactShapeAccess({
      memoryStore: store([]),
      sessionQuarantineFilter: null,
      recentContactShape: value,
      options,
      now: NOW,
    });

    expect(result.recentContactShape).toBeUndefined();
  });

  it('withholds a shape when any live source belongs to another canonical contact', async () => {
    const result = await resolveRecentContactShapeAccess({
      memoryStore: store([source('memory-1', 'contact-2')]),
      sessionQuarantineFilter: null,
      recentContactShape: shape(),
      options,
      now: NOW,
    });

    expect(result.recentContactShape).toBeUndefined();
    expect(result.authorizedSourceMemories).toEqual([]);
    expect(result.withheldSourceMemoryIds).toEqual(['memory-1']);
  });

  it('filters out blocked DM/intimate sources per-source while retaining shareable group sources', async () => {
    const sharedRoomId = 'discord:guild:friends-lounge';
    const dmIntimateSource: PurrMemory = {
      ...source('memory-dm-intimate'),
      sensitivity: 'intimate',
      provenance: { channelId: 'dm:contact-1', subjectContactId: 'contact-1' },
    };
    const sharedSourceA: PurrMemory = {
      ...source('memory-shared-a'),
      sensitivity: 'personal',
      provenance: { channelId: sharedRoomId, subjectContactId: 'contact-1' },
    };
    const sharedSourceB: PurrMemory = {
      ...source('memory-shared-b'),
      sensitivity: 'public',
      provenance: { channelId: sharedRoomId, subjectContactId: 'contact-1' },
    };

    const result = await resolveRecentContactShapeAccess({
      memoryStore: store([dmIntimateSource, sharedSourceA, sharedSourceB]),
      sessionQuarantineFilter: null,
      recentContactShape: shape({
        sourceMemoryIds: ['memory-dm-intimate', 'memory-shared-a', 'memory-shared-b'],
      }),
      options: {
        trustLevel: 'trusted',
        channelPrivacy: 'invite_only',
        broadcast: false,
        canonicalContactId: 'contact-1',
        roomVisibility: {
          currentChannelId: sharedRoomId,
          conversationScope: createGroupConversationScope({ channelId: sharedRoomId }),
        },
      },
      now: NOW,
    });

    expect(result.recentContactShape).toBeDefined();
    expect(result.recentContactShape?.summary).toBe('A recent, bounded impression.');
    expect(result.recentContactShape?.sourceMemoryIds).toEqual([
      'memory-shared-a',
      'memory-shared-b',
    ]);
    expect(result.authorizedSourceMemories.map(memory => memory.id)).toEqual([
      'memory-shared-a',
      'memory-shared-b',
    ]);
    expect(result.withheldSourceMemoryIds).toEqual(['memory-dm-intimate']);
    expect(result.withheldSummary?.totalCount).toBe(1);
  });

  it('gives a companion DM the summary only when every source may be read there', async () => {
    const companionDm = 'companion-dm:lyra:vesper';
    const shared = (id: string): PurrMemory => ({
      ...source(id), provenance: { channelId: companionDm, subjectContactId: 'contact-1' },
    });
    const read = async (sources: PurrMemory[]) => await resolveRecentContactShapeAccess({
      memoryStore: store(sources),
      sessionQuarantineFilter: null,
      recentContactShape: shape({ sourceMemoryIds: sources.map(memory => memory.id) }),
      options: { ...options, audienceChannelId: companionDm },
      now: NOW,
    });

    expect((await read([shared('memory-a'), shared('memory-b')])).recentContactShape).toBeDefined();
    const mixed = await read([shared('memory-a'), source('memory-human-dm')]);
    expect(mixed.recentContactShape).toBeUndefined();
    expect(mixed.authorizedSourceMemories).toEqual([]);
    expect(mixed.withheldSourceMemoryIds).toEqual(['memory-human-dm']);
  });

  it('drops the shape when zero shareable sources remain after per-source filtering', async () => {
    const sharedRoomId = 'discord:guild:friends-lounge';
    const dmOnlySource: PurrMemory = {
      ...source('memory-dm-only'),
      sensitivity: 'personal',
      provenance: { channelId: 'dm:contact-1', subjectContactId: 'contact-1' },
    };

    const result = await resolveRecentContactShapeAccess({
      memoryStore: store([dmOnlySource]),
      sessionQuarantineFilter: null,
      recentContactShape: shape({ sourceMemoryIds: ['memory-dm-only'] }),
      options: {
        trustLevel: 'trusted',
        channelPrivacy: 'invite_only',
        broadcast: false,
        canonicalContactId: 'contact-1',
        roomVisibility: {
          currentChannelId: sharedRoomId,
          conversationScope: createGroupConversationScope({ channelId: sharedRoomId }),
        },
      },
      now: NOW,
    });

    expect(result.recentContactShape).toBeUndefined();
    expect(result.authorizedSourceMemories).toEqual([]);
    expect(result.withheldSourceMemoryIds).toEqual(['memory-dm-only']);
  });
});
