import { describe, it, expect } from 'vitest';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import {
  buildAutonomousActionMemoryContext,
  evaluateMemoryPrivacyRisk,
  inferMemorySourceTypeFromSourceRef,
  inferImportedMemoryType,
  initializeImportedMemorySalience,
  memoryMatchesScopeQuery,
  normalizeMemoryProvenance,
  resolvePersistedMemoryType,
} from './types.js';

describe('memory import normalization policy', () => {
  it('maps only the evidenced legacy fact type and quarantines other unsupported types', () => {
    expect(resolvePersistedMemoryType('semantic')).toEqual({
      disposition: 'valid',
      type: 'semantic',
    });
    expect(resolvePersistedMemoryType('fact')).toEqual({
      disposition: 'mapped',
      originalType: 'fact',
      type: 'semantic',
      repairVersion: 1,
      reason: 'legacy_fact_category_is_semantic',
    });
    expect(resolvePersistedMemoryType('profile_fact')).toEqual({
      disposition: 'quarantine',
      originalType: 'profile_fact',
      repairVersion: 1,
      reason: 'unsupported_memory_type',
    });
  });

  it('infers type from relational text signals when explicit type is missing', () => {
    const inferred = inferImportedMemoryType({
      text: 'My partner prefers direct communication and quiet evenings.',
      tags: ['legacy-import'],
    });
    expect(inferred).toBe('relational');
  });

  it('biases salience by recency and criticality', () => {
    const now = Date.parse('2026-02-26T00:00:00.000Z');
    const staleLowPriority = initializeImportedMemorySalience({
      type: 'semantic',
      importance: 0.22,
      extractedAt: now - (420 * 24 * 60 * 60 * 1000),
      now,
    });
    const recentCritical = initializeImportedMemorySalience({
      type: 'boundary',
      importance: 0.91,
      tags: ['critical'],
      text: 'Do not disclose private details in public channels.',
      extractedAt: now - (2 * 24 * 60 * 60 * 1000),
      now,
    });

    expect(staleLowPriority).toBeLessThan(0.4);
    expect(recentCritical).toBeGreaterThan(0.85);
  });

  it('builds structured autonomous-action provenance for self-configuration writes', () => {
    const context = buildAutonomousActionMemoryContext({
      toolName: 'heartbeat_update_policy',
      action: 'update',
      reason: 'Reduce pressure from hourly reflections',
      timestampMs: Date.parse('2026-04-01T12:00:00.000Z'),
    });

    expect(context.sourceRef).toBe(
      'source:autonomous_action|tool:heartbeat_update_policy|action:update|timestamp:2026-04-01T12:00:00.000Z',
    );
    expect(context.provenanceRefs).toEqual(expect.arrayContaining([
      'source_type=autonomous_action',
      'tool=heartbeat_update_policy',
      'action=update',
      'timestamp=2026-04-01T12:00:00.000Z',
      'reason=Reduce pressure from hourly reflections',
    ]));
    expect(context.tags).toEqual(expect.arrayContaining([
      'autonomous_action',
      'self_configuration',
      'heartbeat_update_policy',
      'update',
    ]));
    expect(context.scopeRef).toEqual({
      kind: 'system',
      id: 'self-configuration',
      label: 'Self-configuration',
    });
    expect(context.scopeTags).toEqual(expect.arrayContaining([
      'autonomous_action',
      'self_configuration',
      'heartbeat_update_policy',
      'update',
    ]));
  });

  it('normalizes structured group attribution provenance', () => {
    expect(normalizeMemoryProvenance({
      channelId: 'discord-room',
      icpDyadId: '11111111-1111-4111-8111-111111111111',
      sourceActivityIds: ['activity-b', 'activity-a', 'activity-b', ' '],
      sourceTurnIds: ['turn-b', 'turn-a', 'turn-b'],
      companionId: '11111111-1111-4111-8111-111111111111',
      triggerContactId: 'contact-trigger',
      routedContactId: 'contact-morgan',
      sourceContactId: 'contact-dragon',
      sourceAuthorId: 'dragon',
      sourceSpeakerName: 'Example Partner',
      subjectContactId: 'contact-morgan',
      subjectName: 'Morgan',
      addressMode: 'mention_of_companion',
      routingReason: 'structured_subject_metadata',
      sourceMessageIds: [14, 12, 12, 0, -1, 'bad'],
      sourceSpanStartMessageId: 12,
      sourceSpanEndMessageId: 14,
    })).toEqual({
      channelId: 'discord-room',
      icpDyadId: '11111111-1111-4111-8111-111111111111',
      sourceActivityIds: ['activity-a', 'activity-b'],
      sourceTurnIds: ['turn-a', 'turn-b'],
      companionId: '11111111-1111-4111-8111-111111111111',
      triggerContactId: 'contact-trigger',
      routedContactId: 'contact-morgan',
      sourceContactId: 'contact-dragon',
      sourceAuthorId: 'dragon',
      sourceSpeakerName: 'Example Partner',
      subjectContactId: 'contact-morgan',
      subjectName: 'Morgan',
      addressMode: 'mention_of_companion',
      routingReason: 'structured_subject_metadata',
      sourceMessageIds: [12, 14],
      sourceSpanStartMessageId: 12,
      sourceSpanEndMessageId: 14,
    });
  });

  it('normalizes and infers structured subagent provenance', () => {
    expect(normalizeMemoryProvenance({
      subagentId: 'subagent-42',
      actor: 'subagent',
      toolName: 'memory',
      toolCallId: 'call-42',
    })).toEqual({
      subagentId: 'subagent-42',
      actor: 'subagent',
      toolName: 'memory',
      toolCallId: 'call-42',
    });
    expect(inferMemorySourceTypeFromSourceRef(
      'source:subagent:subagent-42|tool:memory|action:write|invocation:call-42',
    )).toBe('subagent');
  });
});

describe('evaluateMemoryPrivacyRisk', () => {
  const riskFrom = (channelId: string) => evaluateMemoryPrivacyRisk({
    sensitivity: 'personal',
    tags: [],
    sourceRef: `${channelId}:extract|source:session`,
  }).risk;

  it('treats a person\'s own browser thread as the private source it is', () => {
    const thread = companionUiThreadChannelId(
      '11111111-1111-4111-8111-111111111111',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    expect(riskFrom(thread)).toBe(riskFrom('api:operator'));
    expect(riskFrom(thread)).toBeGreaterThan(riskFrom('unheard-of:channel'));
  });
});

describe('memoryMatchesScopeQuery', () => {
  const scopedMemory = {
    scopeRef: { kind: 'project', id: 'garden' },
    scopeTags: ['project:garden'],
  };

  it('requires both refs and tags in only mode when both are specified', () => {
    const query = {
      refs: [{ kind: 'project', id: 'garden' }],
      tags: ['project:atrium'],
      mode: 'only' as const,
    };
    // Ref matches but the tag does not: only mode must reject.
    expect(memoryMatchesScopeQuery(scopedMemory, query)).toBe(false);
    // Tag matches but the ref does not: only mode must reject.
    expect(memoryMatchesScopeQuery(scopedMemory, {
      refs: [{ kind: 'project', id: 'atrium' }],
      tags: ['project:garden'],
      mode: 'only',
    })).toBe(false);
    // Both dimensions match: only mode accepts.
    expect(memoryMatchesScopeQuery(scopedMemory, {
      refs: [{ kind: 'project', id: 'garden' }],
      tags: ['project:garden'],
      mode: 'only',
    })).toBe(true);
  });

  it('accepts a single specified dimension in only mode', () => {
    expect(memoryMatchesScopeQuery(scopedMemory, {
      refs: [{ kind: 'project', id: 'garden' }],
      mode: 'only',
    })).toBe(true);
    expect(memoryMatchesScopeQuery(scopedMemory, {
      tags: ['project:atrium'],
      mode: 'only',
    })).toBe(false);
  });

  it('keeps OR semantics for prefer mode', () => {
    expect(memoryMatchesScopeQuery(scopedMemory, {
      refs: [{ kind: 'project', id: 'atrium' }],
      tags: ['project:garden'],
      mode: 'prefer',
    })).toBe(true);
  });
});
