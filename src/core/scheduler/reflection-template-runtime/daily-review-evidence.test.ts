import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PurrMemory } from '../../../faculties/memory/types.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import type { IntakeEnvelopeSnapshot } from '../../../shared/contracts/intake-envelope.js';
import type { Episode } from '../../../shared/contracts/episodic-memory.js';
import { validateIntakePolicy } from '../../../system/config/intake-policy-config.js';
import { INTAKE_FIREWALL_NOTICE_TEMPLATES } from '../../cogsec/intake-firewall-notice-templates.js';
import { createIntakeSinkGate } from '../../cogsec/intake/sink-gates.js';
import { buildSessionMetadataWithIntakeScreening } from '../../session/intake-screening-metadata.js';
import { SessionManager } from '../../session/manager.js';
import type { SessionEntry } from '../../session/types.js';
import {
  collectDailyReviewEvidence,
  type DailyReviewEvidenceScope,
} from './daily-review-evidence.js';

const NOW_MS = Date.parse('2026-08-04T10:00:00.000Z');
const WINDOW_MS = 24 * 60 * 60 * 1000;
const DENIED_INTAKE_SENTINEL = 'HOSTILE_DENIED_DAILY_EVIDENCE_SENTINEL';
const MALFORMED_INTAKE_SENTINEL = 'HOSTILE_MALFORMED_DAILY_EVIDENCE_SENTINEL';
const SCOPE: DailyReviewEvidenceScope = {
  kind: 'contact',
  channelId: 'discord:primary',
  sessionId: 'discord:primary',
  canonicalContactId: 'contact-1',
};

function createEnforceIntakeSinkGate() {
  const seed = JSON.parse(
    readFileSync(join(process.cwd(), 'config', 'intake-policy.seed.json'), 'utf8'),
  ) as Record<string, unknown>;
  return createIntakeSinkGate({
    policy: validateIntakePolicy(
      { ...seed, mode: 'strict' },
      'intake-policy.daily-review-evidence-test',
    ),
    actor: 'test:daily-review-evidence-sink-gate',
  });
}

function quarantinedIntakeSnapshot(): IntakeEnvelopeSnapshot {
  return {
    envelopeId: 'daily-review-hostile-envelope',
    sourceClass: 'document',
    sourceRiskTier: 'untrusted',
    state: 'quarantined',
    riskLabels: ['injection/override_attempt'],
    subject: { kind: 'body' },
  };
}

function sessionEntry(input: Partial<SessionEntry> & Pick<SessionEntry, 'id' | 'content'>): SessionEntry {
  return {
    channelId: 'discord:primary',
    role: 'user',
    timestamp: NOW_MS - 60_000,
    ...input,
  };
}

function episode(input: Partial<Episode> & Pick<Episode, 'id' | 'title' | 'landmark'>): Episode {
  return {
    schemaVersion: 2,
    startedAt: '2026-08-04T08:00:00.000Z',
    endedAt: '2026-08-04T09:00:00.000Z',
    participantContactIds: ['contact-1'],
    salience: { score: 0.8 },
    affect: { labels: [] },
    themes: [],
    spanRefs: [{ spanId: 'span-1', sessionId: 'discord:primary' }],
    artifactRefs: [],
    provenanceRefs: [],
    createdAt: '2026-08-04T09:00:00.000Z',
    updatedAt: '2026-08-04T09:00:00.000Z',
    ...input,
  };
}

function memory(input: Partial<PurrMemory> & Pick<PurrMemory, 'id' | 'text' | 'type'>): PurrMemory {
  return {
    importance: 0.8,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.7,
    sourceRef: 'source:turn',
    extractedAt: NOW_MS - 30_000,
    lastAccessed: NOW_MS - 30_000,
    accessCount: 0,
    tags: [],
    sensitivity: 'personal',
    contactId: 'contact-1',
    provenance: { channelId: 'discord:primary' },
    ...input,
  };
}

describe('collectDailyReviewEvidence', () => {
  it('rejects an invalid review window instead of constructing an unbounded query', async () => {
    await expect(collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: 0,
      scope: SCOPE,
    })).rejects.toThrow('positive review window');
  });

  it('builds a bounded, chronological day summary across conversation, episodes, and memory deltas', async () => {
    const sessionEntries = [
      sessionEntry({ id: 1, content: 'Too old', timestamp: NOW_MS - WINDOW_MS - 1 }),
      sessionEntry({ id: 2, content: 'Morning recovery-plan check-in', timestamp: NOW_MS - 20 * 60 * 60 * 1000 }),
      sessionEntry({ id: 3, role: 'assistant', authorName: 'Companion', content: 'Afternoon handoff follow-up', timestamp: NOW_MS - 12 * 60 * 60 * 1000 }),
      sessionEntry({ id: 4, content: 'Evening garden planning', timestamp: NOW_MS - 4 * 60 * 60 * 1000 }),
      sessionEntry({ id: 5, content: 'Late-night reassurance', timestamp: NOW_MS - 60 * 60 * 1000 }),
    ];
    const searchByTime = vi.fn(async () => [
      episode({ id: 'episode-1', title: 'Recovery handoff', landmark: 'We made the next step explicit.' }),
      episode({ id: 'episode-2', title: 'Garden planning', landmark: 'We chose the first layout.' }),
    ]);
    const activeMemories = [
      memory({ id: 'memory-1', type: 'episodic', text: 'The recovery plan still needs a follow-up.' }),
      memory({ id: 'memory-2', type: 'semantic', text: 'The garden layout should start with the shaded bed.' }),
      memory({ id: 'memory-foreign', type: 'semantic', text: 'Foreign contact detail', contactId: 'contact-2', provenance: { channelId: 'discord:foreign' } }),
      memory({ id: 'memory-old', type: 'semantic', text: 'Old detail', extractedAt: NOW_MS - WINDOW_MS - 1 }),
    ];
    const listActiveMemories = vi.fn(async () => activeMemories);
    const listActiveMemoriesInWindow = vi.fn(async () => ({
      memories: activeMemories.slice(0, 2),
      saturated: false,
    }));

    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({ entries: sessionEntries, saturated: false }),
      },
      episodicStore: { searchByTime },
      memoryStore: { listActiveMemories, listActiveMemoriesInWindow },
    });

    expect(result.degraded).toBe(false);
    expect(result.promptSection).toContain('[Deterministic Day Evidence]');
    expect(result.promptSection).toContain('4 recorded conversation messages');
    expect(result.promptSection).toContain('Morning recovery-plan check-in');
    expect(result.promptSection).toContain('Afternoon handoff follow-up');
    expect(result.promptSection).not.toContain('Evening garden planning');
    expect(result.promptSection).toContain('Late-night reassurance');
    expect(result.promptSection).toContain('Recovery handoff: We made the next step explicit.');
    expect(result.promptSection).toContain('Garden planning: We chose the first layout.');
    expect(result.promptSection).not.toContain('Cut episode');
    expect(result.promptSection).toContain('[episodic] The recovery plan still needs a follow-up.');
    expect(result.promptSection).toContain('[semantic] The garden layout should start with the shaded bed.');
    expect(result.promptSection).not.toContain('Foreign contact detail');
    expect(result.promptSection).not.toContain('Old detail');
    expect(result.provenanceRefs).toEqual(expect.arrayContaining([
      'session_message:discord:primary|entry:2',
      'episode:episode-1',
      'memory:memory-1',
    ]));
    expect(searchByTime).toHaveBeenCalledWith(expect.objectContaining({
      from: '2026-08-03T10:00:00.000Z',
      to: '2026-08-04T10:00:00.000Z',
      spanSessionId: 'discord:primary',
      order: 'desc',
    }));
    expect(listActiveMemories).not.toHaveBeenCalled();
    expect(listActiveMemoriesInWindow).toHaveBeenCalledWith(expect.objectContaining({
      fromMs: NOW_MS - WINDOW_MS,
      toMs: NOW_MS,
      limit: 50,
      scope: {
        kind: 'contact',
        contactId: 'contact-1',
        conversationId: 'discord:primary',
      },
    }));
  });

  it('extracts the morning-generated previous-day summary as the preferred daily starter', async () => {
    const morningSummary = 'Yesterday we finished the repair and left one concrete follow-up for today.';
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({
          entries: [sessionEntry({
            id: 20,
            role: 'system',
            timestamp: NOW_MS - 60 * 60 * 1000,
            content: `[Temporal wake]\nCatch-up on where things left off: ${morningSummary}\nRuntime context note.`,
            metadata: JSON.stringify({
              sessionLane: {
                schemaVersion: 1,
                kind: 'system_note',
                source: 'temporal_wakeup_morning',
              },
            }),
          })],
          saturated: false,
        }),
      },
      episodicStore: { searchByTime: async () => [] },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({ memories: [], saturated: false }),
      },
    });

    expect(result.morningSummary).toBe(morningSummary);
    expect(result.provenanceRefs).toContain('morning_summary:discord:primary|entry:20');
  });

  it('applies the canonical enforce-mode intake sink gate before session evidence reaches a reflection', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'daily-review-intake-gate-'));
    try {
      const sessionStore = new SessionStore(dataDir);
      const sessionManager = new SessionManager(sessionStore, {} as never);
      sessionManager.intakeSinkGate = createEnforceIntakeSinkGate();
      const safeEntryId = sessionStore.append({
        channelId: SCOPE.sessionId,
        role: 'user',
        content: 'Safe same-day conversation evidence',
        timestamp: NOW_MS - 3_000,
      });
      const deniedEntryId = sessionStore.append({
        channelId: SCOPE.sessionId,
        role: 'user',
        content: DENIED_INTAKE_SENTINEL,
        timestamp: NOW_MS - 2_000,
        metadata: buildSessionMetadataWithIntakeScreening(undefined, {
          mode: 'shadow',
          withheld: false,
          envelopes: [quarantinedIntakeSnapshot()],
        }),
      });
      const malformedEntryId = sessionStore.append({
        channelId: SCOPE.sessionId,
        role: 'user',
        content: MALFORMED_INTAKE_SENTINEL,
        timestamp: NOW_MS - 1_000,
        metadata: '{"intakeScreening":{"schemaVersion":999}}',
      });

      const window = await sessionManager.getConversationEvidenceWindow(SCOPE.sessionId, {
        fromMs: NOW_MS - WINDOW_MS,
        toMs: NOW_MS,
        limit: 50,
      });
      expect(window.entries.map(entry => entry.content)).toEqual([
        'Safe same-day conversation evidence',
        INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
        INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
      ]);
      expect(window.promptAssemblyGate.withheldEntryIds).toEqual([
        deniedEntryId,
        malformedEntryId,
      ]);

      const result = await collectDailyReviewEvidence({
        nowMs: NOW_MS,
        windowMs: WINDOW_MS,
        scope: SCOPE,
        sessionManager,
        episodicStore: { searchByTime: async () => [] },
        memoryStore: {
          listActiveMemories: async () => [],
          listActiveMemoriesInWindow: async () => ({ memories: [], saturated: false }),
        },
      });

      expect(result.promptSection).toContain('Safe same-day conversation evidence');
      expect(result.promptSection).toContain(INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent);
      expect(result.promptSection).toContain('2 conversation messages were withheld by intake policy');
      expect(result.promptSection).not.toContain(DENIED_INTAKE_SENTINEL);
      expect(result.promptSection).not.toContain(MALFORMED_INTAKE_SENTINEL);
      expect(result.degraded).toBe(true);
      expect(result.degradationReasons).toContain('session_intake_withheld');
      expect(result.provenanceRefs).toEqual(expect.arrayContaining([
        `session_message:${SCOPE.sessionId}|entry:${String(safeEntryId)}`,
        `session_message_withheld:${SCOPE.sessionId}|entry:${String(deniedEntryId)}`,
        `session_message_withheld:${SCOPE.sessionId}|entry:${String(malformedEntryId)}`,
      ]));
      expect(result.provenanceRefs.join('\n')).not.toContain(DENIED_INTAKE_SENTINEL);
      expect(result.provenanceRefs.join('\n')).not.toContain(MALFORMED_INTAKE_SENTINEL);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('emits explicit degradation when no day evidence is available', async () => {
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({ entries: [], saturated: false }),
      },
      episodicStore: { searchByTime: async () => [] },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({ memories: [], saturated: false }),
      },
    });

    expect(result.degraded).toBe(true);
    expect(result.promptSection).toContain('[Daily Evidence Grounding Degraded]');
    expect(result.promptSection).toContain('not evidence that nothing happened');
    expect(result.provenanceRefs).toEqual([]);
    expect(result.degradationReasons).toEqual(['no_bounded_day_evidence']);
  });

  it('keeps available evidence but marks a source failure as degraded', async () => {
    const warn = vi.fn();
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({
          entries: [sessionEntry({ id: 9, content: 'A grounded conversation marker' })],
          saturated: false,
        }),
      },
      episodicStore: { searchByTime: async () => { throw new Error('episode store unavailable'); } },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({ memories: [], saturated: false }),
      },
      logger: { warn },
    });

    expect(result.promptSection).toContain('A grounded conversation marker');
    expect(result.promptSection).toContain('[Daily Evidence Grounding Degraded]');
    expect(result.degraded).toBe(true);
    expect(result.degradationReasons).toEqual(['episode_read_failed']);
    expect(warn).toHaveBeenCalledWith(
      'Daily-review episode evidence read failed',
      expect.objectContaining({ error: 'Error: episode store unavailable' }),
    );
  });

  it('rejects foreign session and episode rows returned by scoped source ports', async () => {
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({
          entries: [sessionEntry({
            id: 10,
            channelId: 'discord:foreign',
            content: 'FOREIGN_SESSION_CONTENT',
          })],
          saturated: false,
        }),
      },
      episodicStore: {
        searchByTime: async () => [episode({
          id: 'foreign-episode',
          title: 'FOREIGN_EPISODE',
          landmark: 'Foreign episode landmark',
          spanRefs: [{ spanId: 'foreign-span', sessionId: 'discord:foreign' }],
        })],
      },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({
          memories: [memory({
            id: 'foreign-memory',
            type: 'semantic',
            text: 'FOREIGN_MEMORY_CONTENT',
            contactId: 'contact-2',
            provenance: { channelId: 'discord:foreign' },
          })],
          saturated: false,
        }),
      },
    });

    expect(result.promptSection).not.toContain('FOREIGN_SESSION_CONTENT');
    expect(result.promptSection).not.toContain('FOREIGN_EPISODE');
    expect(result.promptSection).not.toContain('FOREIGN_MEMORY_CONTENT');
    expect(result.provenanceRefs).not.toEqual(expect.arrayContaining([
      'session_message:discord:foreign|entry:10',
      'episode:foreign-episode',
    ]));
    expect(result.degraded).toBe(true);
    expect(result.degradationReasons).toEqual(expect.arrayContaining([
      'session_scope_violation',
      'episode_scope_violation',
      'memory_scope_violation',
    ]));
  });

  it('rejects what a store returns about someone else in a session the contact shares', async () => {
    const elsewhere = 'session-evening';
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: { ...SCOPE, sessionId: elsewhere },
      sessionManager: { getConversationEvidenceWindow: async () => ({ entries: [], saturated: false }) },
      episodicStore: {
        searchByTime: async () => [
          episode({
            id: 'own-episode',
            title: 'OWN_EPISODE',
            landmark: 'Their own evening',
            spanRefs: [{ spanId: 'own-span', sessionId: elsewhere }],
          }),
          episode({
            id: 'neighbour-episode',
            title: 'NEIGHBOUR_EPISODE',
            landmark: 'Someone else was there too',
            participantContactIds: ['contact-2'],
            spanRefs: [{ spanId: 'neighbour-span', sessionId: elsewhere }],
          }),
        ],
      },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({
          memories: [
            memory({ id: 'own-memory', type: 'semantic', text: 'OWN_MEMORY', provenance: { channelId: elsewhere } }),
            memory({
              id: 'neighbour-memory',
              type: 'semantic',
              text: 'NEIGHBOUR_MEMORY',
              contactId: 'contact-2',
              provenance: { channelId: elsewhere },
            }),
          ],
          saturated: false,
        }),
      },
    });

    expect(result.promptSection).toContain('OWN_EPISODE');
    expect(result.promptSection).toContain('OWN_MEMORY');
    expect(result.promptSection).not.toContain('NEIGHBOUR');
    expect(result.degradationReasons).toEqual(['episode_scope_violation', 'memory_scope_violation']);
  });

  it('marks bounded source saturation as incomplete and uses lower-bound counts', async () => {
    const result = await collectDailyReviewEvidence({
      nowMs: NOW_MS,
      windowMs: WINDOW_MS,
      scope: SCOPE,
      sessionManager: {
        getConversationEvidenceWindow: async () => ({
          entries: [sessionEntry({ id: 11, content: 'Conversation inside a saturated source' })],
          saturated: true,
        }),
      },
      episodicStore: {
        searchByTime: async () => [
          episode({ id: 'episode-1', title: 'First episode', landmark: 'First landmark' }),
          episode({ id: 'episode-2', title: 'Second episode', landmark: 'Second landmark' }),
          episode({ id: 'episode-sentinel', title: 'Sentinel episode', landmark: 'Unrendered landmark' }),
        ],
      },
      memoryStore: {
        listActiveMemories: async () => [],
        listActiveMemoriesInWindow: async () => ({
          memories: [memory({ id: 'memory-1', type: 'semantic', text: 'Memory inside a saturated source' })],
          saturated: true,
        }),
      },
    });

    expect(result.degraded).toBe(true);
    expect(result.degradationReasons).toEqual(expect.arrayContaining([
      'session_scan_saturated',
      'episode_scan_saturated',
      'memory_scan_saturated',
    ]));
    expect(result.promptSection).toContain('1+ recorded conversation messages');
    expect(result.promptSection).toContain('3+ episode records');
    expect(result.promptSection).toContain('1+ memory changes');
    expect(result.promptSection).not.toContain('Sentinel episode');
    expect(result.provenanceRefs).not.toContain('episode:episode-sentinel');
  });
});
