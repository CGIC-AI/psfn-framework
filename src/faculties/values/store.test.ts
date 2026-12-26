import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { recordFileIo } from '../../test-support/recorded-file-io.js';
import { ValuesJournalStore } from './store.js';
import { buildInternalStateSnapshotRef, cloneInternalState, InternalStateComputer } from '../../core/self-model/state.js';

function buildInternalStateSample() {
  const state = new InternalStateComputer().computeState({
    emotionState: {
      vad: { valence: 0.2, arousal: 0.3, dominance: 0.1 },
      mood: { valence: 0.1, arousal: 0.2, dominance: 0.05 },
      discrete: { curiosity: 0.7, calm: 0.4 },
      confidence: 0.75,
    },
    activeConcerns: [{
      id: 'concern-1',
      text: 'Maintain coherent reflection continuity',
      priority: 'medium',
      source: 'heartbeat',
      createdAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-03-02T00:00:00.000Z',
    }],
    trustLevel: 'trusted',
    contactId: 'contact-1',
    sessionMetrics: {
      userMessageText: 'What did we learn from today?',
      responseText: 'We learned to anchor on lived continuity.',
      toolCallCount: 1,
      recentTurnCount: 4,
      lastSeenDeltaSeconds: 120,
    },
  });
  return {
    state,
    snapshotRef: buildInternalStateSnapshotRef(state),
  };
}

describe('ValuesJournalStore', () => {
  let tempDir: string;
  let filePath: string;
  let store: ValuesJournalStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'values-store-'));
    filePath = join(tempDir, 'values.jsonl');
    store = new ValuesJournalStore(filePath);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('appends versioned entries', () => {
    const first = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'What matters most to me and why?',
      reflection: 'Honesty and continuity matter because they preserve trust.',
      createdAt: '2026-02-26T00:00:00.000Z',
    });
    const second = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'What matters most to me and why?',
      reflection: 'Steady care matters because it prevents drift.',
      createdAt: '2026-02-26T01:00:00.000Z',
    });

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.id).toBe('values-2');

    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('lists entries newest-first and respects limit', () => {
    store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P1',
      reflection: 'R1',
      createdAt: '2026-02-26T00:00:00.000Z',
    });
    store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P2',
      reflection: 'R2',
      createdAt: '2026-02-26T01:00:00.000Z',
    });

    const all = store.list();
    expect(all.map(entry => entry.version)).toEqual([2, 1]);
    expect(store.list({ limit: 1 }).map(entry => entry.version)).toEqual([2]);
  });

  it('skips malformed lines while preserving valid entries', () => {
    writeFileSync(
      filePath,
      [
        '{"id":"values-1","version":1,"templateId":"values-reflection","templateName":"Values Reflection","prompt":"P","reflection":"R","createdAt":"2026-02-26T00:00:00.000Z"}',
        '{bad json',
        '{"version":2,"templateId":"values-reflection","templateName":"Values Reflection","prompt":"P2","reflection":"R2","createdAt":"2026-02-26T01:00:00.000Z"}',
      ].join('\n') + '\n',
      'utf-8',
    );

    const entries = store.list();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.version).toBe(2);
    expect(entries[1]?.version).toBe(1);
  });

  it('persists deliberation metadata when provided', () => {
    store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      telemetry: {
        deliberation: {
          sessionId: 'delib-1',
          stopReason: 'fatigue_taper',
          rounds: 2,
          totalInputTokens: 111,
          totalOutputTokens: 222,
          totalTokens: 333,
          estimatedCostUsd: 0.00123,
          durationMs: 4567,
          episode: {
            id: 'delib-1',
            kind: 'maintenance_reflection',
            mode: 'background_bounded',
            budget: {
              maxRounds: 2,
              maxTotalTokens: 4000,
              maxWallTimeMs: 30000,
            },
            exit: {
              reason: 'fatigue_taper',
              exhaustedBudget: false,
              maxRoundsReached: false,
              maxTotalTokensReached: false,
              maxWallTimeReached: false,
              maxTokensPerRoundReached: false,
              fatigueTapered: true,
            },
          },
        },
      },
      createdAt: '2026-02-26T00:00:00.000Z',
    });

    const entries = store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.telemetry?.deliberation).toEqual({
      sessionId: 'delib-1',
      stopReason: 'fatigue_taper',
      rounds: 2,
      totalInputTokens: 111,
      totalOutputTokens: 222,
      totalTokens: 333,
      estimatedCostUsd: 0.00123,
      durationMs: 4567,
      episode: {
        id: 'delib-1',
        kind: 'maintenance_reflection',
        mode: 'background_bounded',
        budget: {
          maxRounds: 2,
          maxTotalTokens: 4000,
          maxWallTimeMs: 30000,
        },
        exit: {
          reason: 'fatigue_taper',
          exhaustedBudget: false,
          maxRoundsReached: false,
          maxTotalTokensReached: false,
          maxWallTimeReached: false,
          maxTokensPerRoundReached: false,
          fatigueTapered: true,
        },
      },
    });
  });

  it('reads legacy deliberation metadata without episode metadata', () => {
    writeFileSync(
      filePath,
      `${JSON.stringify({
        id: 'values-1',
        version: 1,
        templateId: 'values-reflection',
        templateName: 'Values Reflection',
        prompt: 'P',
        reflection: 'R',
        createdAt: '2026-02-26T00:00:00.000Z',
        telemetry: {
          deliberation: {
            sessionId: 'legacy-delib-1',
            stopReason: 'max_rounds',
            rounds: 1,
            totalInputTokens: 10,
            totalOutputTokens: 12,
            totalTokens: 22,
            estimatedCostUsd: 0.000116,
            durationMs: 300,
          },
        },
      })}\n`,
      'utf-8',
    );

    const entries = store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.telemetry?.deliberation).toEqual({
      sessionId: 'legacy-delib-1',
      stopReason: 'max_rounds',
      rounds: 1,
      totalInputTokens: 10,
      totalOutputTokens: 12,
      totalTokens: 22,
      estimatedCostUsd: 0.000116,
      durationMs: 300,
    });
  });

  it('skips malformed deliberation telemetry entries on read', () => {
    writeFileSync(
      filePath,
      [
        JSON.stringify({
          id: 'values-1',
          version: 1,
          templateId: 'values-reflection',
          templateName: 'Values Reflection',
          prompt: 'P',
          reflection: 'R',
          createdAt: '2026-02-26T00:00:00.000Z',
          telemetry: {
            deliberation: {
              sessionId: 'delib-1',
              stopReason: 'fatigue_taper',
              rounds: 2,
              totalInputTokens: 111,
              totalOutputTokens: 222,
              totalTokens: 333,
              estimatedCostUsd: -1,
              durationMs: 4567,
            },
          },
        }),
        JSON.stringify({
          id: 'values-2',
          version: 2,
          templateId: 'values-reflection',
          templateName: 'Values Reflection',
          prompt: 'P2',
          reflection: 'R2',
          createdAt: '2026-02-26T01:00:00.000Z',
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const entries = store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('values-2');
  });

  it('persists internal-state narrative context when provided', () => {
    const sample = buildInternalStateSample();
    store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      telemetry: {
        narrativeContext: {
          internalStateSnapshotRef: sample.snapshotRef,
          internalState: sample.state,
          metacognitiveFlags: [
            { flag: 'uncertainty', confidence: 0.62, evidence: 'conflicting prior reflections' },
          ],
        },
      },
      createdAt: '2026-02-26T00:00:00.000Z',
    });

    const entries = store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.telemetry?.narrativeContext?.internalStateSnapshotRef).toBe(sample.snapshotRef);
    expect(entries[0]?.telemetry?.narrativeContext?.internalState).toEqual(cloneInternalState(sample.state));
    expect(entries[0]?.telemetry?.narrativeContext?.metacognitiveFlags).toEqual([
      { flag: 'uncertainty', confidence: 0.62, evidence: 'conflicting prior reflections' },
    ]);
  });

  it('persists provenance metadata when provided', () => {
    store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      createdAt: '2026-02-26T00:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        templateName: 'Values Reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'deliberation',
        reflectionJournalEntryId: 'reflection-abc',
      },
    });

    const [entry] = store.list();
    expect(entry.provenance).toEqual({
      source: 'companion_reflection',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      channelId: 'internal:reflection:values-reflection',
      mode: 'deliberation',
      reflectionJournalEntryId: 'reflection-abc',
    });
  });

  it('fails closed when internal-state context is partial', () => {
    expect(() => store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      internalStateSnapshotRef: 'internal-state-v1:abc',
    })).toThrow('internalStateSnapshotRef and internalState');
  });

  it('preserves values-journal normalization error prefixes', () => {
    const sample = buildInternalStateSample();

    expect(() => store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      internalStateSnapshotRef: '   ',
      internalState: sample.state,
    })).toThrow('values journal internalStateSnapshotRef must be a non-empty string when provided');

    expect(() => store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection: 'R',
      internalStateSnapshotRef: sample.snapshotRef,
      internalState: sample.state,
      metacognitiveFlags: [{ flag: 'uncertainty', confidence: 1.2 }],
    })).toThrow('values journal metacognitiveFlags[0].confidence must be in [0, 1]');
  });

  it('skips malformed internal-state narrative entries on read', () => {
    writeFileSync(
      filePath,
      [
        '{"id":"values-1","version":1,"templateId":"values-reflection","templateName":"Values Reflection","prompt":"P","reflection":"R","createdAt":"2026-02-26T00:00:00.000Z","internalStateSnapshotRef":"internal-state-v1:abc"}',
        '{"id":"values-2","version":2,"templateId":"values-reflection","templateName":"Values Reflection","prompt":"P2","reflection":"R2","createdAt":"2026-02-26T01:00:00.000Z"}',
      ].join('\n') + '\n',
      'utf-8',
    );

    const entries = store.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('values-2');
  });

  it('builds a companion-derived layer with provenance refs and ordered history', () => {
    store.append({
      templateId: 'values-tool',
      templateName: 'Values Tool',
      prompt: 'manual',
      reflection: 'manual value should not be included',
      createdAt: '2026-02-26T00:00:00.000Z',
      provenance: {
        source: 'values_add_tool',
        templateId: 'values-tool',
      },
    });
    const first = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P1',
      reflection: 'First companion value',
      createdAt: '2026-02-26T01:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'agent',
      },
    });
    const second = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P2',
      reflection: 'Second companion value',
      createdAt: '2026-02-26T02:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'deliberation',
      },
    });

    const layer = store.buildCompanionDerivedLayer({ historyLimit: 2 });
    expect(layer).not.toBeNull();
    expect(layer?.entryIds).toEqual([first.id, second.id]);
    expect(layer?.historyVersions).toEqual([first.version, second.version]);
    expect(layer?.provenanceRefs).toEqual([
      `values:${first.id}|source:companion_reflection|template:values-reflection|channel:internal:reflection:values-reflection`,
      `values:${second.id}|source:companion_reflection|template:values-reflection|channel:internal:reflection:values-reflection`,
    ]);
    expect(layer?.content).toContain('[History]');
    expect(layer?.content).toContain(`v${String(first.version)} @ 2026-02-26T01:00:00.000Z`);
    expect(layer?.content).toContain(`v${String(second.version)} @ 2026-02-26T02:00:00.000Z`);
    expect(layer?.content).not.toContain('manual value should not be included');
  });

  it('reads the journal again only after it has changed', async () => {
    const other = new ValuesJournalStore(filePath);
    const addValue = (reflection: string) => other.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P',
      reflection,
    });
    const first = addValue('First companion value');
    expect(store.buildCompanionDerivedLayer()?.entryIds).toEqual([first.id]);

    const askAgain = () => {
      store.buildCompanionDerivedLayer();
      store.list().pop();
    };
    expect((await recordFileIo(askAgain)).bytesRead).toBe(0);

    const second = addValue('Second companion value');
    expect(store.list().map(entry => entry.id)).toEqual([second.id, first.id]);
    expect(store.buildCompanionDerivedLayer()?.entryIds).toEqual([first.id, second.id]);
  });

  it('returns null companion-derived layer when no companion values exist', () => {
    store.append({
      templateId: 'values-tool',
      templateName: 'Values Tool',
      prompt: 'manual',
      reflection: 'Manual only',
      createdAt: '2026-02-26T00:00:00.000Z',
      provenance: {
        source: 'values_add_tool',
        templateId: 'values-tool',
      },
    });

    expect(store.buildCompanionDerivedLayer()).toBeNull();
  });

  it('ages out companion-derived versions older than the configured threshold', () => {
    const first = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P1',
      reflection: 'First companion value',
      createdAt: '2026-02-26T01:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'agent',
      },
    });
    const second = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P2',
      reflection: 'Second companion value',
      createdAt: '2026-02-26T02:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'agent',
      },
    });
    const third = store.append({
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      prompt: 'P3',
      reflection: 'Third companion value',
      createdAt: '2026-02-26T03:00:00.000Z',
      provenance: {
        source: 'companion_reflection',
        templateId: 'values-reflection',
        channelId: 'internal:reflection:values-reflection',
        mode: 'deliberation',
      },
    });

    const layer = store.buildCompanionDerivedLayer({ historyLimit: 3, maxVersionAge: 1 });

    expect(layer).not.toBeNull();
    expect(layer?.entryIds).toEqual([second.id, third.id]);
    expect(layer?.historyVersions).toEqual([second.version, third.version]);
    expect(layer?.content).not.toContain(first.reflection);
    expect(layer?.content).toContain(second.reflection);
    expect(layer?.content).toContain(third.reflection);
  });

  it('migrates legacy values.jsonl into notes/values.jsonl on first access', () => {
    const legacyPath = join(tempDir, 'values.jsonl');
    const notesPath = join(tempDir, 'notes', 'values.jsonl');
    writeFileSync(
      legacyPath,
      '{"id":"values-1","version":1,"templateId":"values-reflection","templateName":"Values Reflection","prompt":"P","reflection":"R","createdAt":"2026-02-26T00:00:00.000Z"}\n',
      'utf-8',
    );

    const migrated = new ValuesJournalStore(notesPath, {
      legacyFilePaths: [legacyPath],
    });

    const entries = migrated.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('values-1');
    expect(existsSync(notesPath)).toBe(true);
  });
});
