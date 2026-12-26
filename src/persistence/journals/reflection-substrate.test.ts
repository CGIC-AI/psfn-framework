import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assembleReflectionContactContextBundle,
  assembleReflectionSubstrateContext,
  buildReflectionProcessId,
  REFLECTION_CONTEXT_GUIDANCE_VERSION,
  ReflectionDailyJournalStore,
  ReflectionProcessLogStore,
  toReflectionDailyJournalProvenanceRef,
  toReflectionProcessLogProvenanceRef,
  toReflectionJournalProvenanceRef,
} from './reflection-substrate.js';
import { NON_CANONICAL_REFLECTION_SUBSTRATE } from './reflection-journal.js';
import {
  resetActiveTimezone,
  setActiveTimezone,
} from '../../shared/time/active-timezone.js';

const ORIGINAL_TZ = process.env.TZ;

describe('reflection substrate stores', () => {
  let tempDir: string;

  beforeEach(() => {
    setActiveTimezone('America/New_York');
    tempDir = mkdtempSync(join(tmpdir(), 'reflection-substrate-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    resetActiveTimezone();
    if (ORIGINAL_TZ === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = ORIGINAL_TZ;
    }
  });

  it('appends reflection daily journal entries into per-day append-only files', () => {
    const store = new ReflectionDailyJournalStore(join(tempDir, 'daily'), {
      now: () => Date.parse('2026-03-31T12:00:00.000Z'),
    });

    store.append({
      source: 'heartbeat_template',
      executionSource: 'scheduled',
      templateId: 'whisper',
      templateName: 'Whisper',
      channelId: 'internal:reflection:whisper',
      prompt: 'Reflect on the day.',
      reflection: 'I stayed steady through a long afternoon.',
      mode: 'agent',
      reflectionJournalEntryId: 'reflection-1',
    });

    const raw = readFileSync(join(tempDir, 'daily', '2026-03-31.jsonl'), 'utf-8').trim();
    const persisted = JSON.parse(raw) as {
      kind: string;
      source: string;
      executionSource: string;
      reflection: string;
      reflectionJournalEntryId?: string;
    };
    expect(persisted.kind).toBe('daily_journal_entry');
    expect(persisted.source).toBe('heartbeat_template');
    expect(persisted.executionSource).toBe('scheduled');
    expect(persisted.reflection).toContain('long afternoon');
    expect(persisted.reflectionJournalEntryId).toBe('reflection-1');
  });

  it('derives the daily reflection date from the active calendar day', () => {
    const store = new ReflectionDailyJournalStore(join(tempDir, 'daily'));

    const entry = store.append({
      source: 'heartbeat_template',
      executionSource: 'scheduled',
      reflection: 'The late evening remains part of Monday.',
      createdAt: '2026-03-03T04:30:00.000Z',
    });

    expect(entry.date).toBe('2026-03-02');
    expect(entry.createdAt).toBe('2026-03-03T04:30:00.000Z');
    expect(readdirSync(join(tempDir, 'daily'))).toEqual(['2026-03-02.jsonl']);
  });

  it('appends long-process reflection entries into a per-process log', () => {
    const store = new ReflectionProcessLogStore(join(tempDir, 'processes'), {
      now: () => Date.parse('2026-03-31T13:00:00.000Z'),
    });
    const processId = buildReflectionProcessId('Values Reflection Deliberation', () => 1_700_000_000_000);

    store.append({
      processId,
      processLabel: 'Values Reflection Deliberation',
      processType: 'reflection_deliberation',
      stage: 'started',
      executionSource: 'scheduled',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      channelId: 'internal:reflection:values-reflection',
      prompt: 'Reflect carefully on your current values.',
    });
    store.append({
      processId,
      processLabel: 'Values Reflection Deliberation',
      processType: 'reflection_deliberation',
      stage: 'completed',
      executionSource: 'scheduled',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      channelId: 'internal:reflection:values-reflection',
      prompt: 'Reflect carefully on your current values.',
      reflection: 'I noticed continuity mattered more than novelty.',
      deliberation: {
        sessionId: 'delib-1',
        stopReason: 'stop',
        rounds: 2,
        totalInputTokens: 120,
        totalOutputTokens: 80,
        totalTokens: 200,
        estimatedCostUsd: 0.004,
        durationMs: 800,
      },
    });

    const files = readdirSync(join(tempDir, 'processes'));
    expect(files).toHaveLength(1);

    const raw = readFileSync(join(tempDir, 'processes', files[0] ?? ''), 'utf-8').trim();
    const lines = raw.split('\n').filter(line => line.trim().length > 0);
    expect(lines).toHaveLength(2);
    const started = JSON.parse(lines[0] ?? '{}') as { stage: string };
    const completed = JSON.parse(lines[1] ?? '{}') as {
      stage: string;
      reflection?: string;
      deliberation?: { sessionId?: string };
    };
    expect(started.stage).toBe('started');
    expect(completed.stage).toBe('completed');
    expect(completed.reflection).toContain('continuity mattered');
    expect(completed.deliberation?.sessionId).toBe('delib-1');
  });

  it('lists recent entries and assembles non-canonical substrate replay context', () => {
    const dailyStore = new ReflectionDailyJournalStore(join(tempDir, 'daily'));
    const processStore = new ReflectionProcessLogStore(join(tempDir, 'processes'));

    dailyStore.append({
      source: 'heartbeat_template',
      executionSource: 'scheduled',
      templateId: 'daily-review',
      templateName: 'Daily Review',
      channelId: 'internal:reflection:daily-review',
      prompt: 'Review the day.',
      reflection: 'The day kept returning to steadiness under pressure.',
      mode: 'agent',
      createdAt: '2026-03-31T08:00:00.000Z',
    });
    const processId = buildReflectionProcessId('Values Reflection Deliberation', () => 1_700_000_000_000);
    processStore.append({
      processId,
      processLabel: 'Values Reflection Deliberation',
      processType: 'reflection_deliberation',
      stage: 'completed',
      executionSource: 'scheduled',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      channelId: 'internal:reflection:values-reflection',
      prompt: 'Reflect carefully on your current values.',
      reflection: 'Continuity and care remained durable values.',
      createdAt: '2026-03-31T09:00:00.000Z',
    });

    const recentDaily = dailyStore.listRecent({ limit: 1 });
    const recentProcesses = processStore.listRecent({ limit: 1, stages: ['completed'] });
    const recentJournal = [{
      id: 'reflection-1',
      templateId: 'experiential-review',
      templateName: 'Experiential Review',
      prompt: 'Describe your recent experience.',
      reflection: 'I noticed an uncertainty pattern around unresolved ownership.',
      channelId: 'internal:reflection:experiential-review',
      mode: 'agent' as const,
      createdAt: '2026-03-31T07:00:00.000Z',
    }];

    const context = assembleReflectionSubstrateContext({
      recentReflectionJournalEntries: recentJournal,
      recentDailyJournalEntries: recentDaily,
      recentProcessLogEntries: recentProcesses,
    });

    expect(context?.canonicalTruthBoundary).toBe(NON_CANONICAL_REFLECTION_SUBSTRATE);
    expect(context?.self).toContain('[Reflection Self Substrate]');
    expect(context?.self).toContain('not canonical truth');
    expect(context?.self).toContain('Continuity and care remained durable values');
    expect(context?.relational).toContain('[Reflection Relational Substrate]');
    expect(context?.relational).toContain('steadiness under pressure');
    expect(context?.affect).toContain('[Reflection Affect Substrate]');
    expect(context?.affect).toContain('uncertainty pattern around unresolved ownership');
    expect(context?.provenanceRefs).toEqual([
      toReflectionJournalProvenanceRef(recentJournal[0]!),
      toReflectionDailyJournalProvenanceRef(recentDaily[0]!),
      toReflectionProcessLogProvenanceRef(recentProcesses[0]!),
    ]);
  });

  describe('finding runs in the process logs', () => {
    const startedMs = Date.parse('2026-03-01T08:00:00.000Z');
    const DAY_MS = 86_400_000;

    function appendRun(
      store: ReflectionProcessLogStore,
      day: number,
      stages: Array<'started' | 'completed' | 'failed'>,
      templateId = 'daily-review',
      executionSource: 'scheduled' | 'manual' = 'scheduled',
    ): string {
      const processId = buildReflectionProcessId(
        `${templateId}-${executionSource}`,
        () => startedMs + day * DAY_MS,
      );
      for (const [index, stage] of stages.entries()) {
        store.append({
          processId,
          processLabel: 'Review',
          processType: 'reflection_deliberation',
          stage,
          executionSource,
          templateId,
          templateName: 'Review',
          channelId: `internal:reflection:${templateId}`,
          prompt: 'Review the day.',
          ...(stage === 'completed' ? { reflection: `Day ${String(day)}` } : {}),
          ...(stage === 'failed' ? { error: `Day ${String(day)} failed` } : {}),
          createdAt: new Date(startedMs + day * DAY_MS + index * 60_000).toISOString(),
        });
      }
      return processId;
    }

    /** Reading a directory fails, so a store that opens an older run is found out. */
    function forbidReading(rootDir: string, processId: string): void {
      rmSync(join(rootDir, `${processId}.jsonl`));
      mkdirSync(join(rootDir, `${processId}.jsonl`));
    }

    it('opens only the newest runs until it has enough entries', () => {
      const rootDir = join(tempDir, 'processes');
      const store = new ReflectionProcessLogStore(rootDir);
      const old = Array.from({ length: 12 }, (_, day) => appendRun(store, day, ['started', 'completed']));
      appendRun(store, 12, ['started', 'failed']);
      appendRun(store, 13, ['started', 'completed'], 'musing', 'manual');
      appendRun(store, 14, ['started']);
      for (const processId of old) forbidReading(rootDir, processId);

      expect(store.listRecent({ limit: 2, stages: ['completed', 'failed'] })
        .map(entry => entry.reflection ?? entry.error)).toEqual(['Day 13', 'Day 12 failed']);
    });

    it('does not go back for ever when no run says how it ended', () => {
      const rootDir = join(tempDir, 'processes');
      const store = new ReflectionProcessLogStore(rootDir);
      const longAgo = appendRun(store, 0, ['started', 'completed']);
      for (let day = 1; day <= 60; day += 1) appendRun(store, day, ['started']);
      forbidReading(rootDir, longAgo);

      expect(store.listRecent({ limit: 2, stages: ['completed', 'failed'] })).toEqual([]);
    });

    it('finds the newest run with a label without opening the others', () => {
      const rootDir = join(tempDir, 'processes');
      const store = new ReflectionProcessLogStore(rootDir);
      const others = [
        appendRun(store, 0, ['started', 'completed']),
        appendRun(store, 1, ['started', 'failed'], 'musing'),
        appendRun(store, 4, ['started'], 'daily-review', 'manual'),
        appendRun(store, 5, ['started'], 'daily-review-scheduled-extra'),
      ];
      const daily = appendRun(store, 2, ['started', 'failed']);
      const musing = appendRun(store, 3, ['started'], 'musing');
      for (const processId of others) forbidReading(rootDir, processId);

      const runs = store.readNewestRuns([
        'daily-review-scheduled', 'musing-scheduled', 'weekly-review-scheduled',
      ]);

      expect([...runs].map(([label, entries]) => (
        [label, entries.map(entry => [entry.processId, entry.stage])]
      ))).toEqual([
        ['daily-review-scheduled', [[daily, 'started'], [daily, 'failed']]],
        ['musing-scheduled', [[musing, 'started']]],
      ]);
    });
  });

  it('assembles a contact-scoped reflection context bundle with live chat, memories, and follow-ups', () => {
    const bundle = assembleReflectionContactContextBundle({
      contactId: 'contact-1',
      companionName: 'Companion',
      contactDisplayName: 'Ari',
      trustLevel: 'trusted',
      primarySessionId: 'discord:primary-session',
      lastSeen: '2026-03-31T12:00:00.000Z',
      lastSeenDeltaSeconds: 90,
      currentVAD: { valence: 0.2, arousal: -0.15, dominance: 0.05 },
      emotionalSnapshot: {
        baselineValence: 0.08,
        moodValence: 0.18,
        moodDrift: 0.1,
        moodSamples: 3,
        lastMoodUpdateEpochMs: 1_700_000_000_000,
      },
      emotionalTimeSeries: [
        { valence: -0.1, confidence: 0.7, observedAtMs: 1_699_999_000_000 },
        { valence: 0.18, confidence: 0.84, observedAtMs: 1_700_000_000_000 },
      ],
      recentSessionMessages: [
        { role: 'user', content: 'I wanted to follow up on yesterday.' },
        { role: 'assistant', content: 'I am here and tracking that thread.' },
      ],
      memoryBlock: '[Retrieved Memory]\n- contact-scoped recollection',
      activeConcerns: [
        { id: 'concern-1', text: 'Clarify the recovery timeline', priority: 'high', source: 'appraisal', expiresAt: '2026-04-01T12:00:00.000Z' },
        { id: 'concern-2', text: 'Revisit the travel dates', priority: 'medium', source: 'memory' },
        { id: 'concern-3', text: 'Check the garden plan', priority: 'low', source: 'agent' },
        { id: 'concern-4', text: 'Fourth thread should be omitted', priority: 'low', source: 'agent' },
        { id: 'concern-5', text: 'Fifth thread should be omitted', priority: 'low', source: 'agent' },
      ],
      pendingFollowUps: [
        { id: 'follow-up-1', content: 'Check in about the recovery plan', priority: 'medium', timing: 'soon', dueAt: '2026-04-01T09:00:00.000Z', wakeConditions: ['next_user_turn'] },
      ],
    });

    expect(bundle.canonicalTruthBoundary).toBe(NON_CANONICAL_REFLECTION_SUBSTRATE);
    expect(bundle.relational).toContain('[Reflection Contact Evidence]');
    expect(bundle.relational).toContain('Current contact: Ari; trust scope trusted.');
    expect(bundle.relational).toContain('Recent contact status: active.');
    expect(REFLECTION_CONTEXT_GUIDANCE_VERSION).toBe(4);
    expect(bundle.relational).not.toContain('contact_id:');
    expect(bundle.relational).not.toContain('last_seen_delta_seconds:');
    expect(bundle.relational).toContain('I wanted to follow up on yesterday.');
    expect(bundle.relational).toContain('Companion: I am here and tracking that thread.');
    expect(bundle.relational).not.toContain('Assistant: I am here and tracking that thread.');
    expect(bundle.relational).toContain('Clarify the recovery timeline');
    expect(bundle.relational).toContain('[Open Threads]');
    expect(bundle.relational).toContain('2 additional lower-salience threads omitted.');
    expect(bundle.relational).not.toContain('Fourth thread should be omitted');
    expect(bundle.relational).not.toMatch(/\b(?:concerns?|worr(?:y|ies|ied))\b/i);
    expect(bundle.relational).toContain('Check in about the recovery plan');
    expect(bundle.relational).not.toContain('stale silence');
    expect(bundle.relational).not.toContain('silence or absence framing');
    expect(bundle.self).toContain('contact-scoped recollection');
    expect(bundle.affect).toContain('[Reflection Affect Evidence]');
    expect(bundle.affect).toContain('Current affect appears slightly lifted, steady, and balanced.');
    expect(bundle.affect).toContain('Contact mood snapshot appears slightly lifted');
    expect(bundle.affect).toContain('Mood drift is close to the contact baseline.');
    expect(bundle.affect).toContain('Recent affect trend:');
    expect(bundle.affect).toContain('2023-11-14T22:13:20.000Z: slightly lifted (strong confidence)');
    expect(bundle.affect).not.toContain('current_vad:');
    expect(bundle.affect).not.toContain('emotional_snapshot');
    expect(bundle.affect).not.toContain('confidence=');
    expect(bundle.provenanceRefs).toEqual(expect.arrayContaining([
      'reflection_contact:contact-1',
      'reflection_contact_session:discord:primary-session',
      'reflection_contact_session_messages:2',
      'reflection_contact_memory:contact-1',
    ]));
  });

  it('seeds a recent session tail into the reflection memory section when retrieval is empty', () => {
    const bundle = assembleReflectionContactContextBundle({
      contactId: 'contact-1',
      companionName: 'Companion',
      contactDisplayName: 'Ari',
      trustLevel: 'trusted',
      primarySessionId: 'discord:primary-session',
      recentSessionMessages: [
        { role: 'user', content: 'I just sent the update.' },
        { role: 'assistant', content: 'I am tracking the update now.' },
      ],
      memoryBlock: '',
    });

    expect(bundle.self).toContain('[Reflection Memory Retrieval]');
    expect(bundle.self).toContain('[Recent Session Tail]');
    expect(bundle.self).toContain('Memory retrieval was empty, so use this recent live tail as the fallback evidence.');
    expect(bundle.self).toContain('I just sent the update.');
    expect(bundle.self).toContain('I am tracking the update now.');
    expect(bundle.self).toContain('Companion: I am tracking the update now.');
    expect(bundle.self).not.toContain('Assistant: I am tracking the update now.');
    expect(bundle.provenanceRefs).toEqual(expect.arrayContaining([
      'reflection_contact:contact-1',
      'reflection_contact_session_tail:discord:primary-session',
      'reflection_contact_session_tail_messages:2',
    ]));
  });

  it('fails closed when required process-stage fields are missing', () => {
    const store = new ReflectionProcessLogStore(join(tempDir, 'processes'));

    expect(() => store.append({
      processId: 'proc-1',
      processLabel: 'Broken process',
      processType: 'reflection_deliberation',
      stage: 'completed',
      executionSource: 'manual',
    })).toThrow('reflection is required');

    expect(() => store.append({
      processId: 'proc-1',
      processLabel: 'Broken process',
      processType: 'reflection_deliberation',
      stage: 'failed',
      executionSource: 'manual',
      prompt: 'Prompt text',
    })).toThrow('error is required');
  });
});
