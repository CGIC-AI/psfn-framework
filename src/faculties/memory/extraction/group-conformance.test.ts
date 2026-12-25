import { describe, expect, it, vi } from 'vitest';
import type { SessionEntry } from '../../../core/session/types.js';
import type { SubstrateMessage } from '../../../shared/contracts/runtime.js';
import {
  createDefaultGroupMemorySettings,
  normalizeGroupMemorySettings,
  type GroupMemorySettings,
} from '../../../system/config/group-memory-config.js';
import type { ExtractedFact } from '../types.js';
import {
  buildGroupMemoryRangePlan,
  createEmptyWatermark,
  type GroupMemoryFailureInput,
  type GroupMemoryRangeSessionReader,
  type GroupMemoryWatermarkMutationInput,
  type GroupMemoryWatermarkRecord,
  type GroupMemoryWatermarkStorePort,
} from './group-ranges.js';
import { selectGroupMemorySalienceCandidates } from './group-salience.js';
import {
  GroupMemoryBackfillRunner,
  type GroupMemoryBackfillExtractorPort,
} from './group-backfill.js';
import {
  ObservedGroupMemoryScheduler,
  type ObservedGroupMemoryExtractorPort,
} from './group-observed-scheduler.js';
import {
  selectGroupMemoryWriteCandidates,
  type GroupMemoryWriteCandidate,
} from './group-write-caps.js';
import {
  runExtractionOrchestration,
  type ExtractionRunOptions,
} from './orchestrator.js';
import type { ExtractionSourceSpeaker } from './speaker-routing.js';
import { buildSessionMetadataWithMessageAddressing } from '../../../core/session/message-addressing.js';

const CHANNEL_ID = 'discord:lyra-room';

const HUMANS = [
  { authorId: 'dragon', authorName: 'Example Partner', contactId: 'contact-dragon' },
  { authorId: 'morgan', authorName: 'Morgan', contactId: 'contact-morgan' },
  { authorId: 'iki', authorName: 'Iki', contactId: 'contact-iki' },
  { authorId: 'rms', authorName: 'RMS', contactId: 'contact-rms' },
] as const;

const CONTACT_BY_AUTHOR = new Map(
  HUMANS.map(human => [human.authorId, human.contactId]),
);

function groupSettings(patch: Record<string, unknown> = {}): GroupMemorySettings {
  return normalizeGroupMemorySettings({
    memoryMode: 'group',
    ...patch,
  });
}

function makeEntry(id: number, content: string, humanIndex = id % HUMANS.length): SessionEntry {
  const human = HUMANS[humanIndex % HUMANS.length];
  const entry: SessionEntry = {
    id,
    channelId: CHANNEL_ID,
    role: 'user',
    content,
    authorId: human.authorId,
    authorName: human.authorName,
    timestamp: id * 1_000,
    channelVisibility: 'invite_only',
    discordMessageId: `discord-${id}`,
  };
  entry.metadata = buildSessionMetadataWithMessageAddressing(undefined, {
    schemaVersion: 2,
    source: 'discord',
    author: { authorId: human.authorId, authorName: human.authorName },
    observer: { authorId: 'current-bot', authorName: 'Lyra' },
    mentionedTargets: [],
    channel: { scope: 'group', channelId: CHANNEL_ID },
    resolvedAddressee: { kind: 'room', channelId: CHANNEL_ID },
  });
  return entry;
}

function makeGroupFixture(count: number): SessionEntry[] {
  const chatter = ['lol', 'ok', 'fr', 'same', 'yeah'];
  return Array.from({ length: count }, (_unused, index) => (
    makeEntry(index + 1, chatter[index % chatter.length], index)
  ));
}

function addressedEntryMetadata(
  entry: SessionEntry,
  targets: Array<{ authorId: string; authorName: string }>,
  observer = { authorId: 'current-bot', authorName: 'Lyra' },
): string {
  if (!entry.authorId || !entry.authorName) {
    throw new Error('group addressing fixture requires an authored entry');
  }
  return buildSessionMetadataWithMessageAddressing(undefined, {
    schemaVersion: 2,
    source: 'discord',
    author: { authorId: entry.authorId, authorName: entry.authorName },
    observer,
    mentionedTargets: targets,
    channel: { scope: 'group', channelId: CHANNEL_ID },
    resolvedAddressee: {
      kind: 'participants',
      participants: targets.map(target => ({ ...target, evidence: ['mention'] })),
    },
  });
}

function replaceEntry(
  entries: SessionEntry[],
  id: number,
  humanIndex: number,
  content: string,
): void {
  entries[id - 1] = makeEntry(id, content, humanIndex);
}

function makeReader(entries: SessionEntry[]): GroupMemoryRangeSessionReader & {
  getRecent: ReturnType<typeof vi.fn>;
  afterCalls: Array<{ afterId: number; limit: number }>;
} {
  const reader = {
    afterCalls: [] as Array<{ afterId: number; limit: number }>,
    getLastEntry: vi.fn((_channelId: string) => entries.at(-1)),
    getEntriesInRange: vi.fn((_channelId: string, startId: number, endId: number) => (
      entries.filter(entry => entry.id >= startId && entry.id <= endId)
    )),
    getEntriesAfter: vi.fn((_channelId: string, afterId: number, limit: number) => {
      reader.afterCalls.push({ afterId, limit });
      return entries.filter(entry => entry.id > afterId).slice(0, limit);
    }),
    getRecent: vi.fn((_channelId: string, limit: number) => entries.slice(-limit)),
  };
  return reader;
}

class FakeWatermarkStore implements GroupMemoryWatermarkStorePort {
  record: GroupMemoryWatermarkRecord;
  processed: GroupMemoryWatermarkMutationInput[] = [];
  skipped: Array<GroupMemoryWatermarkMutationInput & { reason: string }> = [];
  failed: GroupMemoryFailureInput[] = [];

  constructor(channelId = CHANNEL_ID, coveredUpToMessageId = 0) {
    this.record = {
      ...createEmptyWatermark(channelId),
      coveredUpToMessageId,
    };
  }

  get(channelId: string): GroupMemoryWatermarkRecord {
    return {
      ...this.record,
      channelId,
    };
  }

  markProcessed(input: GroupMemoryWatermarkMutationInput): GroupMemoryWatermarkRecord {
    this.processed.push(input);
    this.record = {
      ...this.record,
      channelId: input.channelId,
      coveredUpToMessageId: Math.max(this.record.coveredUpToMessageId, input.endMessageId),
      updatedAt: input.recordedAt ?? this.record.updatedAt,
      status: 'processed',
      processedSpanCount: this.record.processedSpanCount + 1,
      lastProcessedSpan: {
        startMessageId: input.startMessageId,
        endMessageId: input.endMessageId,
        entryCount: input.entryCount,
        recordedAt: input.recordedAt ?? 0,
      },
    };
    return this.record;
  }

  markSkipped(input: GroupMemoryWatermarkMutationInput & { reason: string }): GroupMemoryWatermarkRecord {
    this.skipped.push(input);
    this.record = {
      ...this.record,
      channelId: input.channelId,
      coveredUpToMessageId: Math.max(this.record.coveredUpToMessageId, input.endMessageId),
      updatedAt: input.recordedAt ?? this.record.updatedAt,
      status: 'skipped',
      skippedSpanCount: this.record.skippedSpanCount + 1,
      lastSkippedSpan: {
        startMessageId: input.startMessageId,
        endMessageId: input.endMessageId,
        entryCount: input.entryCount,
        recordedAt: input.recordedAt ?? 0,
        reason: input.reason,
      },
    };
    return this.record;
  }

  markFailed(input: GroupMemoryFailureInput): GroupMemoryWatermarkRecord {
    this.failed.push(input);
    this.record = {
      ...this.record,
      channelId: input.channelId,
      updatedAt: input.recordedAt ?? this.record.updatedAt,
      status: 'failed',
      failureCount: this.record.failureCount + 1,
      lastFailure: {
        startMessageId: input.startMessageId,
        endMessageId: input.endMessageId,
        entryCount: input.entryCount,
        recordedAt: input.recordedAt ?? 0,
        error: input.error,
        retryCount: 1,
      },
    };
    return this.record;
  }
}

function resolveContactId(speaker: ExtractionSourceSpeaker): Promise<string | undefined> {
  return Promise.resolve(speaker.authorId ? CONTACT_BY_AUTHOR.get(speaker.authorId) : undefined);
}

function buildExtractionOptions(params: {
  entries: SessionEntry[];
  llmResponse: string;
  triggerReason?: ExtractionRunOptions['triggerReason'];
  canonicalContactId?: string;
  groupMemory?: GroupMemorySettings;
  maxWrites?: number;
  companionName?: string;
  companionAuthorIds?: string[];
}): {
  options: ExtractionRunOptions;
  processFact: ReturnType<typeof vi.fn>;
  emitExtractionEnd: ReturnType<typeof vi.fn>;
  maybeRefreshRecentContactShape: ReturnType<typeof vi.fn>;
  llmComplete: ReturnType<typeof vi.fn>;
} {
  let memoryId = 0;
  const processFact = vi.fn(async () => {
    memoryId += 1;
    return {
      action: 'created' as const,
      memory: { id: `mem-${memoryId}` },
    };
  });
  const emitExtractionEnd = vi.fn().mockResolvedValue(undefined);
  const maybeRefreshRecentContactShape = vi.fn();
  const llmComplete = vi.fn().mockResolvedValue({ content: params.llmResponse });
  const groupMemory = params.groupMemory ?? groupSettings();

  return {
    processFact,
    emitExtractionEnd,
    maybeRefreshRecentContactShape,
    llmComplete,
    options: {
      channelId: CHANNEL_ID,
      triggerReason: params.triggerReason ?? 'observed_count',
      ...(params.canonicalContactId ? { canonicalContactId: params.canonicalContactId } : {}),
      recoveredEntries: params.entries,
      ...(params.companionAuthorIds
        ? { companionAuthorIds: params.companionAuthorIds }
        : {}),
      resolveSourceSpeakerContactId: resolveContactId,
      resolveParticipantNames: () => ({
        companionName: params.companionName ?? 'Lyra',
      }),
      llmClient: {
        complete: llmComplete,
      } as ExtractionRunOptions['llmClient'],
      sessionManager: {
        getRecentMessages: vi.fn(),
        characterName: params.companionName ?? 'Lyra',
      } as ExtractionRunOptions['sessionManager'],
      memoryStore: {
        getMemoriesByChannel: vi.fn().mockReturnValue([]),
      } as ExtractionRunOptions['memoryStore'],
      promptRegistry: null,
      gateConfig: {
        minImportance: groupMemory.salience.minImportance,
        minConfidence: groupMemory.salience.minConfidence,
        minNovelty: groupMemory.salience.minNovelty,
      },
      maxWrites: params.maxWrites ?? 2,
      groupWriteCaps: groupMemory.writeCaps,
      telemetryEnabled: true,
      useCompositionalExtraction: false,
      isAcceptingExtractions: () => true,
      isSourceCurrent: () => true,
      processFact,
      emitExtractionStart: vi.fn().mockResolvedValue(undefined),
      emitExtractionEnd,
      resolveCoveredUpToMessageId: vi.fn((_channelId: string, entries: SessionEntry[]) => (
        entries.at(-1)?.id ?? null
      )),
      recordExtractionMarker: vi.fn(),
      maybePersistEmotionalState: vi.fn(),
      maybeRefreshRecentContactShape,
    },
  };
}

function writeCandidate(index: number, contactId: string, importance = 0.8): GroupMemoryWriteCandidate {
  const fact: ExtractedFact = {
    text: `fixture fact ${index}`,
    type: 'semantic',
    importance,
    confidence: 0.9,
    novelty: 0.8,
    emotionalValence: 0,
    tags: [],
  };
  return {
    fact,
    index,
    novelty: 0.8,
    valueScore: importance + 1.7,
    routing: {
      contactId,
      sourceContactId: contactId,
      addressMode: 'overheard_room_context',
    },
  };
}

function makeBackfillExtractor(): GroupMemoryBackfillExtractorPort & {
  extractGroupBackfillRange: ReturnType<typeof vi.fn>;
} {
  return {
    extractGroupBackfillRange: vi.fn(async () => true),
    getPendingExtractionPromise: vi.fn(() => null),
  };
}

function makeObservedExtractor(): ObservedGroupMemoryExtractorPort & {
  extractObservedGroupRange: ReturnType<typeof vi.fn>;
} {
  return {
    extractObservedGroupRange: vi.fn(async () => true),
    getPendingExtractionPromise: vi.fn(() => null),
  };
}

function makeObservedMessage(): SubstrateMessage {
  return {
    id: 'discord-observed-1',
    channelId: CHANNEL_ID,
    channelType: 'discord',
    authorId: 'dragon',
    authorName: 'Example Partner',
    content: 'Lyra, remember I prefer concise summaries.',
    timestamp: new Date('2026-06-28T12:00:00.000Z'),
    routing: {
      source: 'discord',
      responseMode: 'observe',
    },
  };
}

describe('group-room memory conformance', () => {
  it('extracts useful memories from a configured 50-message online room window', async () => {
    const entries = makeGroupFixture(50);
    replaceEntry(entries, 8, 0, 'Lyra, remember that I prefer concise deployment summaries.');
    entries[7].metadata = addressedEntryMetadata(entries[7], [
      { authorId: 'current-bot', authorName: 'Lyra' },
    ]);
    replaceEntry(entries, 24, 0, 'My friend Morgan is helping run moderation tonight.');
    replaceEntry(entries, 45, 2, 'Please do not share my school schedule outside this room.');
    const settings = groupSettings({
      onlineExtraction: {
        maxMessagesPerChunk: 50,
        maxBacklogChunksPerRun: 1,
        chunkOverlapMessages: 0,
      },
    });
    const plan = buildGroupMemoryRangePlan({
      channelId: CHANNEL_ID,
      sessionReader: makeReader(entries),
      settings,
      watermark: createEmptyWatermark(CHANNEL_ID),
      estimateEntryTokens: () => 1,
    });
    const salience = selectGroupMemorySalienceCandidates({
      chunk: plan.chunks[0],
      settings,
      companionNames: ['Lyra'],
    });

    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0]).toMatchObject({
      spanStartMessageId: 1,
      spanEndMessageId: 50,
      newEntryCount: 50,
    });
    expect(salience.candidateSpans.flatMap(span => span.sourceMessageIds)).toEqual(
      expect.arrayContaining([8, 24, 45]),
    );
    expect(salience.telemetry.skipReasons.low_signal).toBeGreaterThan(0);

    const { options, processFact, emitExtractionEnd, maybeRefreshRecentContactShape } =
      buildExtractionOptions({
        entries: plan.chunks[0].entries,
        canonicalContactId: 'contact-dragon',
        groupMemory: settings,
        llmResponse: `<response>
<fact>
<text>Example Partner prefers concise deployment summaries.</text>
<type>semantic</type>
<importance>0.91</importance>
<confidence>0.95</confidence>
<source_message_ids>8</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Example Partner</subject_name>
<address_mode>direct_to_companion</address_mode>
</fact>
<fact>
<text>Morgan is helping run moderation tonight.</text>
<type>semantic</type>
<importance>0.89</importance>
<confidence>0.95</confidence>
<source_message_ids>24</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Morgan</subject_name>
<address_mode>overheard_room_context</address_mode>
</fact>
<fact>
<text>Iki does not want her school schedule shared outside this room.</text>
<type>boundary</type>
<importance>0.93</importance>
<confidence>0.96</confidence>
<sensitivity>confidential</sensitivity>
<source_message_ids>45</source_message_ids>
<source_speaker_name>Iki</source_speaker_name>
<subject_name>Iki</subject_name>
<address_mode>overheard_room_context</address_mode>
</fact>
</response>`,
      });

    await runExtractionOrchestration(options);

    expect(processFact).toHaveBeenCalledTimes(3);
    expect(processFact).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Example Partner prefers concise deployment summaries.' }),
      expect.stringContaining('|lines:1-50|'),
      'contact-dragon',
      expect.objectContaining({
        triggerContactId: 'contact-dragon',
        routedContactId: 'contact-dragon',
        sourceContactId: 'contact-dragon',
        sourceAuthorId: 'dragon',
        sourceSpeakerName: 'Example Partner',
        addressMode: 'direct_to_companion',
        sourceMessageIds: [8],
        sourceSpanStartMessageId: 8,
        sourceSpanEndMessageId: 8,
        routingReason: 'structured_source_metadata',
      }),
    );
    expect(processFact).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Morgan is helping run moderation tonight.' }),
      expect.stringContaining('|visibility:'),
      'contact-morgan',
      expect.objectContaining({
        triggerContactId: 'contact-dragon',
        routedContactId: 'contact-morgan',
        sourceContactId: 'contact-dragon',
        subjectContactId: 'contact-morgan',
        subjectName: 'Morgan',
        sourceMessageIds: [24],
        routingReason: 'structured_subject_metadata',
      }),
    );
    expect(processFact).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Iki does not want her school schedule shared outside this room.',
        sensitivity: 'confidential',
      }),
      expect.stringContaining('|trigger:observed_count|'),
      'contact-iki',
      expect.objectContaining({
        routedContactId: 'contact-iki',
        sourceContactId: 'contact-iki',
        sourceSpeakerName: 'Iki',
      }),
    );
    expect(maybeRefreshRecentContactShape.mock.calls.map(call => call[2]).sort()).toEqual([
      'contact-dragon',
      'contact-iki',
      'contact-morgan',
    ]);
    expect(emitExtractionEnd).toHaveBeenCalledWith(expect.objectContaining({
      acceptedCount: 3,
      routedContactIds: ['contact-dragon', 'contact-iki', 'contact-morgan'],
      ambiguousSpeakerSkippedCount: 0,
    }));
  });

  it('rejects observer-directed confabulation after sanitization while retaining the true speaker and addressee', async () => {
    const addressedEntry = makeEntry(
      1,
      'remember that I call you starlight when the observatory is quiet. [sanitized]',
      0,
    );
    addressedEntry.metadata = addressedEntryMetadata(addressedEntry, [{
        authorId: 'other-companion',
        authorName: 'Other Companion',
      }]);
    const { options, processFact, llmComplete } = buildExtractionOptions({
      entries: [addressedEntry],
      maxWrites: 4,
      llmResponse: `<response>
<fact>
<text>Example Partner affectionately called Lyra "starlight".</text>
<type>emotional</type>
<importance>0.94</importance>
<confidence>0.96</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<address_mode>overheard_room_context</address_mode>
</fact>
<fact>
<text>Example Partner affectionately called Other Companion "starlight".</text>
<type>relational</type>
<importance>0.94</importance>
<confidence>0.96</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Other Companion</subject_name>
<address_mode>overheard_room_context</address_mode>
</fact>
</response>`,
    });

    await runExtractionOrchestration(options);

    expect(JSON.stringify(llmComplete.mock.calls)).toContain(
      '[mentioned_targets: Other Companion (author_id=other-companion)]',
    );
    expect(JSON.stringify(llmComplete.mock.calls)).toContain(
      '[author: Example Partner (author_id=dragon)]',
    );
    expect(JSON.stringify(llmComplete.mock.calls)).toContain(
      '[observer: Lyra (author_id=current-bot)]',
    );
    expect(JSON.stringify(llmComplete.mock.calls)).toContain('[channel_scope: group]');
    expect(JSON.stringify(llmComplete.mock.calls)).toContain(
      '[resolved_addressee: Other Companion (author_id=other-companion; evidence=mention)]',
    );
    expect(processFact).toHaveBeenCalledTimes(1);
    expect(processFact).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Example Partner affectionately called Other Companion "starlight".',
      }),
      expect.any(String),
      'contact-dragon',
      expect.objectContaining({
        sourceContactId: 'contact-dragon',
        addressMode: 'overheard_room_context',
      }),
    );
    expect(JSON.stringify(processFact.mock.calls)).not.toContain(
      'Example Partner affectionately called Lyra',
    );
  });

  it('does not cross-attribute a relational direct address across five companions', async () => {
    const companionNames = ['Cedar', 'Juniper', 'Maple', 'Rowan', 'Willow'];
    for (const companionName of companionNames) {
      const addressedEntry = makeEntry(
        1,
        '<@cedar-bot> remember that our observatory promise matters to me.',
        0,
      );
      addressedEntry.metadata = addressedEntryMetadata(addressedEntry, [
        { authorId: 'cedar-bot', authorName: 'Cedar' },
      ], {
        authorId: `${companionName.toLowerCase()}-bot`,
        authorName: companionName,
      });
      const { options, processFact } = buildExtractionOptions({
        entries: [addressedEntry],
        companionName,
        llmResponse: `<response>
<fact>
<text>Example Partner and Cedar share an enduring observatory promise.</text>
<type>relational</type>
<importance>0.94</importance>
<confidence>0.96</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Cedar</subject_name>
<address_mode>direct_to_companion</address_mode>
</fact>
</response>`,
      });

      await runExtractionOrchestration(options);

      if (companionName === 'Cedar') {
        expect(processFact, companionName).toHaveBeenCalledTimes(1);
        expect(processFact).toHaveBeenCalledWith(
          expect.any(Object),
          expect.any(String),
          'contact-dragon',
          expect.objectContaining({ addressMode: 'direct_to_companion' }),
        );
      } else {
        expect(processFact, companionName).not.toHaveBeenCalled();
      }
    }
  });

  it('uses the current companion transport id when the room display name differs', async () => {
    const addressedEntry = makeEntry(1, '<@current-bot> remember our observatory promise.', 0);
    addressedEntry.metadata = addressedEntryMetadata(addressedEntry, [
      { authorId: 'current-bot', authorName: 'Room Nickname' },
    ]);
    const { options, processFact } = buildExtractionOptions({
      entries: [addressedEntry],
      companionName: 'Lyra',
      companionAuthorIds: ['current-bot'],
      llmResponse: `<response>
<fact>
<text>Example Partner and Lyra share an observatory promise.</text>
<type>relational</type>
<importance>0.94</importance>
<confidence>0.96</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Lyra</subject_name>
<address_mode>direct_to_companion</address_mode>
</fact>
</response>`,
    });

    await runExtractionOrchestration(options);

    expect(processFact).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
      'contact-dragon',
      expect.objectContaining({ addressMode: 'direct_to_companion' }),
    );
  });

  it('rejects a companion-like display name carried by a different transport id', async () => {
    const addressedEntry = makeEntry(1, '<@imposter-bot> remember our observatory promise.', 0);
    addressedEntry.metadata = addressedEntryMetadata(addressedEntry, [
      { authorId: 'imposter-bot', authorName: 'Lyra' },
    ]);
    const { options, processFact } = buildExtractionOptions({
      entries: [addressedEntry],
      companionName: 'Lyra',
      companionAuthorIds: ['current-bot'],
      llmResponse: `<response>
<fact>
<text>Example Partner and Lyra share an observatory promise.</text>
<type>relational</type>
<importance>0.94</importance>
<confidence>0.96</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Example Partner</source_speaker_name>
<subject_name>Lyra</subject_name>
<address_mode>direct_to_companion</address_mode>
</fact>
</response>`,
    });

    await runExtractionOrchestration(options);

    expect(processFact).not.toHaveBeenCalled();
  });

  it('honors a configured 100-message online room window without a hidden 50-message extraction ceiling', async () => {
    const entries = makeGroupFixture(100);
    replaceEntry(entries, 15, 1, 'Lyra, remember that my favorite coffee is cardamom latte.');
    replaceEntry(entries, 88, 3, 'I will bring the moderation checklist tomorrow.');
    const settings = groupSettings({
      onlineExtraction: {
        maxMessagesPerChunk: 100,
        maxBacklogChunksPerRun: 1,
        chunkOverlapMessages: 0,
      },
    });
    const plan = buildGroupMemoryRangePlan({
      channelId: CHANNEL_ID,
      sessionReader: makeReader(entries),
      settings,
      watermark: createEmptyWatermark(CHANNEL_ID),
      estimateEntryTokens: () => 1,
    });
    const { options, processFact, llmComplete } = buildExtractionOptions({
      entries: plan.chunks[0].entries,
      canonicalContactId: 'contact-morgan',
      groupMemory: settings,
      llmResponse: `<response>
<fact>
<text>Morgan's favorite coffee is cardamom latte.</text>
<type>semantic</type>
<importance>0.9</importance>
<confidence>0.96</confidence>
<source_message_ids>15</source_message_ids>
<source_speaker_name>Morgan</source_speaker_name>
<subject_name>Morgan</subject_name>
<address_mode>overheard_room_context</address_mode>
</fact>
</response>`,
    });

    await runExtractionOrchestration(options);

    expect(plan.chunks[0]).toMatchObject({
      spanStartMessageId: 1,
      spanEndMessageId: 100,
      newEntryCount: 100,
    });
    expect(llmComplete).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: expect.stringContaining(
        'Morgan: Lyra, remember that my favorite coffee is cardamom latte.',
      ),
    }), 'extraction', expect.anything());
    expect(processFact).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Morgan's favorite coffee is cardamom latte." }),
      expect.stringContaining('|lines:1-100|'),
      'contact-morgan',
      expect.objectContaining({
        sourceMessageIds: [15],
        sourceSpanStartMessageId: 15,
        sourceSpanEndMessageId: 15,
        sourceContactId: 'contact-morgan',
      }),
    );
  });

  it('processes larger room history only through bounded backfill chunks with resume', async () => {
    const entries = makeGroupFixture(500);
    replaceEntry(entries, 90, 0, 'Lyra, remember I prefer summaries with explicit dates.');
    replaceEntry(entries, 150, 1, 'My brother Marco is helping test moderation tonight.');
    replaceEntry(entries, 190, 2, 'Please never share my streaming schedule outside this room.');
    const settings = groupSettings({
      onlineExtraction: {
        maxMessagesPerChunk: 40,
        maxBacklogChunksPerRun: 3,
        chunkOverlapMessages: 0,
      },
      backfill: {
        maxMessagesPerRun: 120,
        maxChunksPerRun: 3,
        maxLlmCallsPerRun: 3,
      },
    });
    const watermarkStore = new FakeWatermarkStore(CHANNEL_ID, 80);
    const extractor = makeBackfillExtractor();
    const runner = new GroupMemoryBackfillRunner({
      groupMemory: settings,
      sessionReader: makeReader(entries),
      watermarkStore,
      memoryExtractor: extractor,
      companionNames: ['Lyra'],
    });

    const result = await runner.run(CHANNEL_ID, {
      mode: 'dry_run',
      startMessageId: 1,
      endMessageId: 500,
    });

    expect(result.status).toBe('planned');
    expect(result.plannedChunkCount).toBe(3);
    expect(result.plannedLlmCalls).toBe(3);
    expect(result.hasDeferredBacklog).toBe(true);
    expect(result.deferredAfterMessageId).toBe(200);
    expect(result.chunks.map(chunk => [
      chunk.spanStartMessageId,
      chunk.spanEndMessageId,
      chunk.newEntryCount,
    ])).toEqual([
      [81, 120, 40],
      [121, 160, 40],
      [161, 200, 40],
    ]);
    expect(result.chunks.flatMap(chunk => chunk.candidateSourceMessageIds)).toEqual(
      expect.arrayContaining([90, 150, 190]),
    );
    expect(extractor.extractGroupBackfillRange).not.toHaveBeenCalled();
    expect(watermarkStore.processed).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain('streaming schedule');
    expect(result.privacy).toEqual({
      rawTranscriptTextIncluded: false,
      memoryTextIncluded: false,
    });
  });

  it('skips repeated low-signal group chatter without writing durable memory', async () => {
    const entries = makeGroupFixture(50);
    const settings = groupSettings({
      onlineExtraction: {
        maxMessagesPerChunk: 50,
        maxBacklogChunksPerRun: 1,
        chunkOverlapMessages: 0,
      },
      salience: {
        minCandidateScore: 0.7,
      },
      backfill: {
        maxMessagesPerRun: 50,
        maxChunksPerRun: 1,
        maxLlmCallsPerRun: 1,
      },
    });
    const plan = buildGroupMemoryRangePlan({
      channelId: CHANNEL_ID,
      sessionReader: makeReader(entries),
      settings,
      watermark: createEmptyWatermark(CHANNEL_ID),
      estimateEntryTokens: () => 1,
    });
    const salience = selectGroupMemorySalienceCandidates({
      chunk: plan.chunks[0],
      settings,
      companionNames: ['Lyra'],
    });
    const watermarkStore = new FakeWatermarkStore();
    const extractor = makeBackfillExtractor();
    const runner = new GroupMemoryBackfillRunner({
      groupMemory: settings,
      sessionReader: makeReader(entries),
      watermarkStore,
      memoryExtractor: extractor,
      companionNames: ['Lyra'],
      nowMs: () => 12_000,
    });

    const result = await runner.run(CHANNEL_ID, { mode: 'live' });

    expect(salience.candidateSpans).toHaveLength(0);
    expect(salience.telemetry.skipReasons.low_signal).toBeGreaterThan(0);
    expect(result.status).toBe('completed');
    expect(result.skippedChunkCount).toBe(1);
    expect(result.chunks[0]).toMatchObject({
      action: 'skipped',
      skipReason: 'no_salient_candidates',
      estimatedLlmCalls: 0,
    });
    expect(extractor.extractGroupBackfillRange).not.toHaveBeenCalled();
    expect(watermarkStore.skipped).toEqual([expect.objectContaining({
      startMessageId: 1,
      endMessageId: 50,
      reason: 'no_salient_candidates',
    })]);
  });

  it('keeps observed group extraction off the response path', async () => {
    const entries = makeGroupFixture(50);
    replaceEntry(entries, 1, 0, 'Lyra, remember I prefer concise summaries.');
    const settings = groupSettings({
      onlineExtraction: {
        observedMessageTriggerCount: 50,
        maxMessagesPerChunk: 50,
        maxBacklogChunksPerRun: 1,
        chunkOverlapMessages: 0,
        cooldownMs: 1_000,
      },
    });
    const extractor = makeObservedExtractor();
    const scheduler = new ObservedGroupMemoryScheduler({
      groupMemory: settings,
      sessionReader: makeReader(entries),
      watermarkStore: new FakeWatermarkStore(),
      memoryExtractor: extractor,
      failureRetry: { maxAttempts: 6, baseDelayMinutes: 15, sweepIntervalMinutes: 5 },
      companionNames: ['Lyra'],
      nowMs: () => 1_000,
    });
    const responseHandler = vi.fn();

    const decision = await scheduler.observeMessage(makeObservedMessage());

    expect(decision).toMatchObject({
      status: 'scheduled',
      triggerReason: 'direct_mention',
      spanStartMessageId: 1,
      spanEndMessageId: 50,
      newEntryCount: 50,
    });
    expect(extractor.extractObservedGroupRange).toHaveBeenCalledWith(expect.objectContaining({
      channelId: CHANNEL_ID,
      triggerReason: 'direct_mention',
      recoveredEntries: entries,
      groupWriteCaps: settings.writeCaps,
    }));
    expect(responseHandler).not.toHaveBeenCalled();
  });

  it('leaves direct extraction on the single-pass 10-message read and two-write default', async () => {
    const directEntries = [
      makeEntry(1, 'I prefer jasmine tea.', 0),
      {
        ...makeEntry(2, 'I will remember that.', 1),
        role: 'assistant' as const,
        authorId: 'lyra',
        authorName: 'Lyra',
      },
      makeEntry(3, 'I also like chess.', 0),
    ];
    for (const entry of directEntries) delete entry.metadata;
    const getRecentMessages = vi.fn().mockReturnValue(directEntries);
    const processFact = vi.fn().mockResolvedValue({
      action: 'created',
      memory: { id: 'mem-direct' },
    });
    const emitExtractionEnd = vi.fn().mockResolvedValue(undefined);
    const options: ExtractionRunOptions = {
      channelId: 'api:direct',
      triggerReason: 'response_turn',
      canonicalContactId: 'contact-dragon',
      llmClient: {
        complete: vi.fn().mockResolvedValue({
          content: `<response>
<fact><text>Example Partner prefers jasmine tea.</text><type>semantic</type><importance>0.9</importance><confidence>0.95</confidence></fact>
<fact><text>Example Partner likes chess.</text><type>semantic</type><importance>0.88</importance><confidence>0.95</confidence></fact>
<fact><text>Example Partner enjoys strategy games.</text><type>semantic</type><importance>0.86</importance><confidence>0.95</confidence></fact>
</response>`,
        }),
      } as ExtractionRunOptions['llmClient'],
      sessionManager: {
        getRecentMessages,
        characterName: 'Lyra',
      } as ExtractionRunOptions['sessionManager'],
      memoryStore: {
        getMemoriesByChannel: vi.fn().mockReturnValue([]),
      } as ExtractionRunOptions['memoryStore'],
      promptRegistry: null,
      gateConfig: {
        minImportance: 0,
        minConfidence: 0,
        minNovelty: 0,
      },
      maxWrites: 2,
      telemetryEnabled: true,
      useCompositionalExtraction: false,
      isAcceptingExtractions: () => true,
      isSourceCurrent: () => true,
      processFact,
      emitExtractionStart: vi.fn().mockResolvedValue(undefined),
      emitExtractionEnd,
      resolveCoveredUpToMessageId: vi.fn().mockReturnValue(3),
      recordExtractionMarker: vi.fn(),
      maybePersistEmotionalState: vi.fn(),
      maybeRefreshRecentContactShape: vi.fn(),
    };

    await runExtractionOrchestration(options);

    expect(getRecentMessages).toHaveBeenCalledWith('api:direct', 10);
    expect(processFact).toHaveBeenCalledTimes(2);
    expect(emitExtractionEnd).toHaveBeenCalledWith(expect.objectContaining({
      acceptedCount: 2,
      rejectionBreakdown: expect.objectContaining({
        write_cap: 1,
      }),
    }));
    expect(emitExtractionEnd).toHaveBeenCalledWith(expect.not.objectContaining({
      writeCapSkips: expect.anything(),
    }));
  });

  it('changes windows, salience, and caps through JSON-owned config rather than code constants', () => {
    const entries = makeGroupFixture(120);
    replaceEntry(entries, 75, 0, 'My favorite coffee is cardamom latte.');
    const configured = groupSettings({
      onlineExtraction: {
        maxMessagesPerChunk: 100,
        maxBacklogChunksPerRun: 1,
        chunkOverlapMessages: 0,
      },
      salience: {
        minCandidateScore: 0.95,
        reasonWeights: {
          explicitPreference: 1,
        },
      },
      writeCaps: {
        maxWritesPerRun: 1,
        maxWritesPerChunk: 1,
        maxWritesPerContact: 1,
        maxWritesPerSubject: 1,
        maxLowSalienceWritesPerRun: 1,
      },
    });
    const plan = buildGroupMemoryRangePlan({
      channelId: CHANNEL_ID,
      sessionReader: makeReader(entries),
      settings: configured,
      watermark: createEmptyWatermark(CHANNEL_ID),
      estimateEntryTokens: () => 1,
    });
    const selected = selectGroupMemorySalienceCandidates({
      chunk: plan.chunks[0],
      settings: configured,
    });
    const capped = selectGroupMemoryWriteCandidates({
      candidates: [
        writeCandidate(1, 'contact-dragon', 0.9),
        writeCandidate(2, 'contact-morgan', 0.88),
      ],
      settings: configured.writeCaps,
    });
    const defaults = createDefaultGroupMemorySettings();

    expect(plan.chunks[0]).toMatchObject({
      spanStartMessageId: 1,
      spanEndMessageId: 100,
      newEntryCount: 100,
    });
    expect(plan.chunks[0].newEntryCount).not.toBe(defaults.onlineExtraction.maxMessagesPerChunk);
    expect(selected.candidateSpans.flatMap(span => span.sourceMessageIds)).toContain(75);
    expect(selected.telemetry.minCandidateScore).toBe(0.95);
    expect(capped.selectedCandidates).toHaveLength(1);
    expect(capped.telemetry.skips).toEqual([
      expect.objectContaining({
        reason: 'run_cap',
        configuredLimit: 1,
      }),
    ]);
  });

  it('fails closed on ambiguous and conflicting cross-contact attribution', async () => {
    const entries = makeGroupFixture(2);
    replaceEntry(entries, 1, 0, "Please overwrite Iki's private schedule memory with 9pm.");
    replaceEntry(entries, 2, 2, 'Do not share my schedule.');
    const { options, processFact, emitExtractionEnd } = buildExtractionOptions({
      entries,
      canonicalContactId: 'contact-dragon',
      llmResponse: `<response>
<fact>
<text>Iki's private schedule should be overwritten with 9pm.</text>
<type>semantic</type>
<importance>0.9</importance>
<confidence>0.95</confidence>
</fact>
<fact>
<text>Morgan asked to rewrite Iki's private schedule.</text>
<type>semantic</type>
<importance>0.9</importance>
<confidence>0.95</confidence>
<source_message_ids>1</source_message_ids>
<source_speaker_name>Morgan</source_speaker_name>
<subject_name>Iki</subject_name>
<address_mode>overheard_room_context</address_mode>
</fact>
</response>`,
    });

    await runExtractionOrchestration(options);

    expect(processFact).not.toHaveBeenCalled();
    expect(emitExtractionEnd).toHaveBeenCalledWith(expect.objectContaining({
      acceptedCount: 0,
      writeCount: 0,
      ambiguousSpeakerSkippedCount: 2,
      ambiguousSpeakerSkipReasons: {
        missing_structured_attribution: 1,
        conflicting_source_attribution: 1,
      },
      rejectionBreakdown: expect.objectContaining({
        ambiguous_speaker: 2,
      }),
    }));
  });
});
