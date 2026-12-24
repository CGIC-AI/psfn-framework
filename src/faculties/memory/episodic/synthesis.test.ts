import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { SessionEntry } from '../../../core/session/types.js';
import type { LLMProviderPort } from '../../../core/agent/contracts.js';
import { RUNTIME_FALLBACK_NOTICE_TEMPLATES } from '../../../shared/runtime-fallback-provenance.js';
import { FakeEpisodicPool } from '../../../test-support/fake-postgres-episodic-pool.js';
import { PostgresEpisodicStore } from './postgres-store.js';
import type { EpisodicStorePort } from './store-port.js';
import {
  EpisodicSynthesizer,
  sessionEntryClaimKey,
  type EpisodeSegmentationEvent,
} from './synthesis.js';

describe('EpisodicSynthesizer', () => {
  let pool: FakeEpisodicPool;

  function makeStore(): PostgresEpisodicStore {
    pool = new FakeEpisodicPool();
    return new PostgresEpisodicStore(pool as unknown as Pool, {
      now: () => new Date('2026-04-02T08:00:00.000Z'),
    });
  }

  function entry(
    id: number,
    timestamp: string,
    role: SessionEntry['role'],
    content: string,
    metadataOverrides: Record<string, unknown> = {},
  ): SessionEntry {
    const turnId = `00000000-0000-7000-a000-${String(id).padStart(12, '0')}`;
    return {
      id,
      channelId: 'terminal:daily',
      role,
      content,
      authorId: role === 'user' ? 'contact:morgan' : 'assistant:psfn',
      authorName: role === 'user' ? 'Morgan' : 'PSFN',
      timestamp: Date.parse(timestamp),
      metadata: JSON.stringify({
        turn: {
          schemaVersion: 1,
          turnId,
          requestId: `request:${id}`,
          role,
        },
        ...metadataOverrides,
      }),
    };
  }

  it('creates multiple same-day episodes with L0 span provenance and graph links', async () => {
    const store = makeStore();
    const sessionReader = {
      getRecentMessages: () => [
        entry(1, '2026-04-01T10:00:00.000Z', 'user', 'Please debug the atlas project scheduler tests.'),
        entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'I found the atlas project scheduler failure and will patch it.'),
        entry(3, '2026-04-01T12:00:00.000Z', 'user', 'Back to atlas project release planning and validation.'),
        entry(4, '2026-04-01T12:03:00.000Z', 'assistant', 'The atlas project release plan now needs lint and targeted tests.'),
      ],
    };
    const synthesizer = new EpisodicSynthesizer(store, sessionReader, {
      gapSplitMinutes: 45,
      transcriptMessageLimit: 12,
    });

    const result = await synthesizer.run({
      sessionId: 'terminal:daily',
      sourceMessageId: 'turn:4',
    });

    expect(result.createdEpisodes).toHaveLength(2);
    expect(result.skippedEpisodeIds).toEqual([]);
    expect(result.linkedArcs).toHaveLength(1);
    expect(result.linkedArcs[0]).toMatchObject({
      sourceEpisodeId: result.createdEpisodes[0].id,
      targetEpisodeId: result.createdEpisodes[1].id,
      // Shared words link the episodes but do not make them one topic (kwt13).
      arcKind: 'same_theme',
    });

    const episodes = await store.searchByTime({
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-04-01T23:59:59.999Z',
    });
    expect(episodes).toHaveLength(2);
    expect(episodes[0].spanRefs[0]).toMatchObject({
      channelId: 'terminal:daily',
      sessionId: 'terminal:daily',
      startTurnId: '00000000-0000-7000-a000-000000000001',
      endTurnId: '00000000-0000-7000-a000-000000000002',
    });
    expect(episodes[0].provenanceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'l0_span', refId: episodes[0].spanRefs[0].spanId }),
      expect.objectContaining({ kind: 'session', refId: 'terminal:daily' }),
      expect.objectContaining({ kind: 'turn', refId: '00000000-0000-7000-a000-000000000001' }),
    ]));
  });

  it('records a runtime-authored turn in provenance and keeps its text out of the narrative (f54sx)', async () => {
    const store = makeStore();
    const runtimeNotice = entry(
      2,
      '2026-04-01T10:02:00.000Z',
      'assistant',
      RUNTIME_FALLBACK_NOTICE_TEMPLATES.visionUnavailableImageOnly,
      {
        runtimeFallbackProvenance: {
          schemaVersion: 1,
          authoredBy: 'runtime',
          model: 'runtime-fallback',
          strategy: 'runtime_nonfabricating_notice',
        },
      },
    );
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => [
        entry(1, '2026-04-01T10:00:00.000Z', 'user', 'Please debug the atlas project scheduler tests.'),
        runtimeNotice,
        entry(3, '2026-04-01T10:04:00.000Z', 'user', 'Thanks, the atlas project scheduler matters most.'),
      ],
    });

    const result = await synthesizer.run({ sessionId: 'terminal:daily' });
    const episode = result.createdEpisodes[0];
    if (!episode) throw new Error('expected one episode');

    // The chain records that the derivation touched runtime-authored text.
    expect(episode.provenanceRefs).toContainEqual(expect.objectContaining({
      kind: 'turn',
      refId: '00000000-0000-7000-a000-000000000002',
      authoredBy: 'runtime',
    }));
    // A turn she actually authored is NOT marked.
    const authoredRef = episode.provenanceRefs.find(
      ref => ref.refId === '00000000-0000-7000-a000-000000000001',
    );
    expect(authoredRef?.authoredBy).toBeUndefined();

    // The notice is still inside the episode's span — the chain never hides it.
    expect(Date.parse(episode.startedAt)).toBeLessThanOrEqual(runtimeNotice.timestamp);
    expect(Date.parse(episode.endedAt)).toBeGreaterThanOrEqual(runtimeNotice.timestamp);

    // ...but its words never become what the episode is ABOUT.
    const narrative = `${episode.title} ${episode.landmark} ${episode.themes.join(' ')}`;
    expect(narrative).not.toContain('image reader');
    expect(episode.themes).toContain('atlas');

    // Round-trips through the store, so the marker is durable.
    const persisted = await store.getEpisode(episode.id);
    expect(persisted?.provenanceRefs).toContainEqual(expect.objectContaining({
      refId: '00000000-0000-7000-a000-000000000002',
      authoredBy: 'runtime',
    }));
  });

  it('births affect-empty episodes and routes machine emotion heuristics to the machineSignals sidecar (h4fp.6)', async () => {
    const store = makeStore();
    const sessionReader = {
      getRecentMessages: () => [
        // Keyword content that the old inferAffect turned into felt affect:
        // "excited"/"love" (positive), "bug"/"frustrated" (concerned),
        // "fix"/"debug" (focused), plus exclamation-driven arousal.
        entry(1, '2026-04-01T10:00:00.000Z', 'user', 'I am so excited we love this! But there is a frustrating bug.'),
        entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'I will debug and fix the atlas scheduler bug now!'),
      ],
    };
    const synthesizer = new EpisodicSynthesizer(store, sessionReader);

    const result = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(result.createdEpisodes).toHaveLength(1);
    const episode = result.createdEpisodes[0];

    // Born affect-empty: no first-person felt-affect claim from machine keywords.
    expect(episode.affect).toEqual({ labels: [] });
    expect(episode.affect.valence).toBeUndefined();
    expect(episode.affect.arousal).toBeUndefined();
    expect(episode.meaning).toBeUndefined();

    // Machine emotion context lives in the clearly machine-labeled sidecar.
    expect(episode.schemaVersion).toBe(2);
    expect(episode.machineSignals?.source).toBe('deterministic_synthesis');
    expect(episode.machineSignals?.topicTags).toEqual(['concerned', 'focused', 'positive']);
    expect(episode.machineSignals?.vad?.arousal).toBeGreaterThan(0);
    expect(typeof episode.machineSignals?.vad?.valence).toBe('number');

    // The persisted row round-trips through the store with the same shape.
    const persisted = await store.getEpisode(episode.id);
    expect(persisted?.affect).toEqual({ labels: [] });
    expect(persisted?.machineSignals?.topicTags).toEqual(['concerned', 'focused', 'positive']);
  });

  it('is idempotent for repeated rest runs over the same spans', async () => {
    const store = makeStore();
    const entries = [
      entry(1, '2026-04-01T10:00:00.000Z', 'user', 'Discuss project atlas testing and linting.'),
      entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'Project atlas testing and linting are ready to run.'),
    ];
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    });

    const first = await synthesizer.run({ sessionId: 'terminal:daily' });
    const second = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(first.createdEpisodes).toHaveLength(1);
    // The first run claimed both messages, so the second run drops them
    // before grouping and re-processes nothing at all.
    expect(second.claimedEntriesSkipped).toBe(2);
    expect(second.consideredEntries).toBe(0);
    expect(second.candidateEpisodeCount).toBe(0);
    expect(second.createdEpisodes).toEqual([]);
    expect(second.skippedEpisodeIds).toEqual([]);
    expect(await store.listEpisodes()).toHaveLength(1);
    expect((await store.listEpisodeMessageClaims({ status: 'active' })).map(claim => claim.claimKey).sort()).toEqual([
      'l0-message:terminal:daily:1',
      'l0-message:terminal:daily:2',
    ]);
  });

  it('recovers from a future durable watermark and rewrites its processed span behind the run clock', async () => {
    const store = makeStore();
    let entries = [
      entry(1, '2026-04-01T08:00:00.000Z', 'user', 'Review the morning garden notes and watering plan.'),
      entry(2, '2026-04-01T08:02:00.000Z', 'assistant', 'I reviewed the garden notes and recorded the watering plan.'),
    ];
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    }, {
      now: () => Date.parse('2026-04-02T08:00:00.000Z'),
    });
    await synthesizer.run({ sessionId: 'terminal:daily' });
    const originalWatermark = await store.getProcessingWatermark({
      processor: 'episodic_synthesis',
      sourceRef: 'terminal:daily',
      channelId: 'terminal:daily',
      threadId: 'terminal:daily',
      sessionId: 'terminal:daily',
    });
    if (!originalWatermark) throw new Error('Expected initial synthesis watermark');
    await store.upsertProcessingWatermark({
      ...originalWatermark,
      processedStartedAt: '2026-07-15T00:00:00.000Z',
      processedEndedAt: '2026-07-15T00:05:00.000Z',
      lastProcessedAt: '2026-07-15T00:05:00.000Z',
      updatedAt: '2026-07-15T00:05:00.000Z',
    });
    entries = [
      ...entries,
      entry(3, '2026-04-01T10:00:00.000Z', 'user', 'Discuss the atlas recovery plan and tests.'),
      entry(4, '2026-04-01T10:02:00.000Z', 'assistant', 'I will implement the recovery plan and regression tests.'),
    ];

    const result = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(result.createdEpisodes).toHaveLength(1);
    const watermark = await store.getProcessingWatermark({
      processor: 'episodic_synthesis',
      sourceRef: 'terminal:daily',
      channelId: 'terminal:daily',
      threadId: 'terminal:daily',
      sessionId: 'terminal:daily',
    });
    expect(watermark?.processedEndedAt).toBe('2026-04-01T10:02:00.000Z');
    expect(watermark?.lastProcessedAt).toBe('2026-04-01T10:02:00.000Z');
    expect(Date.parse(watermark?.updatedAt ?? '')).toBeLessThanOrEqual(
      Date.parse('2026-04-02T08:00:00.000Z'),
    );
  });

  it('durably rewinds a future watermark even when every retained entry is already claimed', async () => {
    const store = makeStore();
    const entries = [
      entry(1, '2026-04-01T08:00:00.000Z', 'user', 'Review the morning garden notes and watering plan.'),
      entry(2, '2026-04-01T08:02:00.000Z', 'assistant', 'I reviewed the garden notes and recorded the watering plan.'),
    ];
    const now = Date.parse('2026-04-02T08:00:00.000Z');
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    }, {
      now: () => now,
    });
    await synthesizer.run({ sessionId: 'terminal:daily' });
    const scope = {
      processor: 'episodic_synthesis',
      sourceRef: 'terminal:daily',
      channelId: 'terminal:daily',
      threadId: 'terminal:daily',
      sessionId: 'terminal:daily',
    };
    const originalWatermark = await store.getProcessingWatermark(scope);
    if (!originalWatermark) throw new Error('Expected initial synthesis watermark');
    await store.upsertProcessingWatermark({
      ...originalWatermark,
      processedStartedAt: '2026-07-15T00:00:00.000Z',
      processedEndedAt: '2026-07-15T00:05:00.000Z',
      lastProcessedAt: '2026-07-15T00:05:00.000Z',
      updatedAt: '2026-07-15T00:05:00.000Z',
    });

    const result = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(result).toMatchObject({
      claimedEntriesSkipped: 2,
      candidateEpisodeCount: 0,
      createdEpisodes: [],
    });
    const repaired = await store.getProcessingWatermark(scope);
    expect(Date.parse(repaired?.processedEndedAt ?? '')).toBeLessThan(entries[0].timestamp);
    expect(Date.parse(repaired?.lastProcessedAt ?? '')).toBeLessThanOrEqual(now);
    expect(repaired?.artifactsJson).toMatchObject({
      futureWatermarkRepair: {
        previousProcessedEndedAt: '2026-07-15T00:05:00.000Z',
      },
    });
  });

  it('extends an overlapping canonical episode when claims are absent (legacy defense in depth)', async () => {
    const store = makeStore();
    let entries = [
      entry(1, '2026-04-01T10:00:00.000Z', 'user', 'Discuss project atlas testing and linting.'),
      entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'Project atlas testing and linting are ready to run.'),
    ];
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    });

    const first = await synthesizer.run({ sessionId: 'terminal:daily' });
    // Simulate a pre-claiming database: the overlap-merge heuristic must
    // still stop sliding-window duplicates when no claims exist.
    pool.messageClaims.clear();
    entries = [
      ...entries,
      entry(3, '2026-04-01T10:04:00.000Z', 'user', 'Project atlas linting should include the boundary regression test.'),
    ];
    const second = await synthesizer.run({
      sessionId: 'terminal:daily',
      sourceMessageId: 'session-entry:3',
    });

    expect(first.createdEpisodes).toHaveLength(1);
    expect(second.createdEpisodes).toEqual([]);
    expect(second.skippedEpisodeIds).toEqual([first.createdEpisodes[0].id]);

    const episodes = await store.listEpisodes();
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      id: first.createdEpisodes[0].id,
      startedAt: '2026-04-01T10:00:00.000Z',
      endedAt: '2026-04-01T10:04:00.000Z',
    });
    expect(episodes[0].spanRefs).toHaveLength(2);
    expect(episodes[0].provenanceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'l0_span', refId: episodes[0].spanRefs[0].spanId }),
      expect.objectContaining({ kind: 'l0_span', refId: episodes[0].spanRefs[1].spanId }),
      expect.objectContaining({ kind: 'turn', refId: '00000000-0000-7000-a000-000000000003' }),
    ]));

    expect(synthesizer.getProcessingWatermark({
      sessionId: 'terminal:daily',
      threadId: 'terminal:daily',
      channelId: 'terminal:daily',
    })).toMatchObject({
      highWaterTurnId: '00000000-0000-7000-a000-000000000003',
      highWaterMessageId: 'session-entry:3',
      processedStartedAt: '2026-04-01T10:00:00.000Z',
      processedEndedAt: '2026-04-01T10:04:00.000Z',
      canonicalEpisodeIds: [first.createdEpisodes[0].id],
      skippedEpisodeIds: [first.createdEpisodes[0].id],
    });

    const decisions = await store.listEpisodeCandidateDecisions({ canonicalEpisodeId: first.createdEpisodes[0].id });
    expect(decisions).toHaveLength(2);
    expect(decisions.map(decision => decision.status).sort()).toEqual(['canonical', 'merged']);
    const mergedDecision = decisions.find(decision => decision.status === 'merged');
    expect(mergedDecision).toMatchObject({
      canonicalEpisodeId: first.createdEpisodes[0].id,
      mergedIntoEpisodeId: first.createdEpisodes[0].id,
      sourceWatermarkId: expect.any(String),
      reason: 'candidate span deterministically overlapped an active canonical episode',
      candidateJson: {
        decision: {
          action: 'extend',
          canonicalEpisodeId: first.createdEpisodes[0].id,
        },
      },
    });
    const durableWatermark = await store.getProcessingWatermark({
      processor: 'episodic_synthesis',
      sourceRef: 'terminal:daily',
      sessionId: 'terminal:daily',
      threadId: 'terminal:daily',
      channelId: 'terminal:daily',
    });
    expect(durableWatermark).toMatchObject({
      highWaterTurnId: '00000000-0000-7000-a000-000000000003',
      highWaterMessageId: 'session-entry:3',
      reconciliationStatus: 'clean',
      artifactsJson: {
        candidateDecisionIds: expect.arrayContaining(decisions.map(decision => decision.id)),
      },
    });
    const diagnostics = await store.getMaintenanceDiagnostics({ now: '2026-04-01T10:10:00.000Z' });
    expect(diagnostics).toMatchObject({
      candidateDecisionCount: 2,
      decisionCountsByStatus: { canonical: 1, merged: 1 },
      duplicateCandidateCount: 1,
      duplicateEpisodeRate: 0.5,
      mergeDecisionCount: 1,
      watermarkCount: 1,
      pendingWatermarkCount: 1,
      averageProcessingLatencyMs: 0,
      latestProcessedAt: '2026-04-01T10:04:00.000Z',
    });
    expect(diagnostics.oldestQueueAgeMs).toBe(6 * 60 * 1000);

    // The merged pass re-established claims on the canonical episode.
    const activeClaims = await store.listEpisodeMessageClaims({ status: 'active' });
    expect(activeClaims.every(claim => claim.episodeId === first.createdEpisodes[0].id)).toBe(true);
    expect(activeClaims.map(claim => claim.claimKey).sort()).toEqual([
      'l0-message:terminal:daily:1',
      'l0-message:terminal:daily:2',
      'l0-message:terminal:daily:3',
    ]);
  });

  it('classifies richer arc kinds from canonical episode evidence', async () => {
    const cases = [
      {
        expected: 'causal',
        target: 'Atlas project continued because scheduler flakes blocked validation.',
      },
      {
        expected: 'resolution',
        target: 'Atlas project issue resolved after the scheduler fix shipped.',
      },
      {
        expected: 'contrast',
        target: 'Atlas project validation changed and no longer uses smoke-only checks.',
      },
      {
        expected: 'recurrence',
        target: 'Atlas project same issue returned again during routine validation.',
      },
      {
        expected: 'operator_defined',
        target: 'Atlas project validation needs a maintainer-defined checkpoint.',
        metadataOverrides: { operatorNoteId: 'operator-note-1' },
      },
    ] as const;

    // Both conversations carry the same report, so the link is concrete and the
    // wording decides the kind.
    const sharedReport = { artifacts: [{ artifactId: 'atlas-validation-report' }] };

    for (const testCase of cases) {
      const store = makeStore();
        const sessionReader = {
          getRecentMessages: () => [
            entry(10, '2026-04-01T10:00:00.000Z', 'user', 'Atlas project baseline validation plan.', sharedReport),
            entry(11, '2026-04-01T10:02:00.000Z', 'assistant', 'Atlas project baseline validation is captured.'),
            entry(
              12,
              '2026-04-01T12:00:00.000Z',
              'user',
              testCase.target,
              { ...sharedReport, ...testCase.metadataOverrides },
            ),
            entry(
              13,
              '2026-04-01T12:02:00.000Z',
              'assistant',
              `Captured follow-up for ${testCase.target}`,
              testCase.metadataOverrides ?? {},
            ),
          ],
        };
        const synthesizer = new EpisodicSynthesizer(store, sessionReader, {
          gapSplitMinutes: 45,
          transcriptMessageLimit: 12,
        });

        const result = await synthesizer.run({
          sessionId: `terminal:arc-kind:${testCase.expected}`,
          sourceMessageId: `source:${testCase.expected}`,
        });

        expect(result.createdEpisodes).toHaveLength(2);
        expect(result.linkedArcs).toHaveLength(1);
        expect(result.linkedArcs[0]).toMatchObject({
          sourceEpisodeId: result.createdEpisodes[0].id,
          targetEpisodeId: result.createdEpisodes[1].id,
          arcKind: testCase.expected,
        });
        if (testCase.expected === 'operator_defined') {
          expect(result.createdEpisodes[1].provenanceRefs).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: 'operator_note', refId: 'operator-note-1' }),
          ]));
        }
    }
  });

  it('never re-covers claimed turns when a rest boundary shifts; the unclaimed tail is held back', async () => {
    const store = makeStore();
    let entries = [
      entry(1, '2026-04-01T10:00:00.000Z', 'user', 'Review atlas planner test failures and lint output.'),
      entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'Atlas planner tests and lint output are in the same investigation.'),
    ];
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    });

    const first = await synthesizer.run({ sessionId: 'terminal:daily' });
    entries = [
      entry(2, '2026-04-01T10:02:00.000Z', 'assistant', 'Atlas planner tests and lint output are in the same investigation.'),
      entry(3, '2026-04-01T10:04:00.000Z', 'user', 'Keep the atlas planner lint regression tied to this investigation.'),
    ];
    const second = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(first.createdEpisodes).toHaveLength(1);
    // The claimed turn is dropped from the window; the lone unclaimed tail
    // entry is not yet salient on its own, so nothing is re-processed.
    expect(second.claimedEntriesSkipped).toBe(1);
    expect(second.createdEpisodes).toEqual([]);
    expect(second.skippedEpisodeIds).toEqual([]);

    // apq0: a lone (un-arced) episode seeds its own singleton topic thread,
    // threadId === its own id, NOT the session id.
    expect(first.createdEpisodes[0].threadId).toBe(first.createdEpisodes[0].id);
    expect(await store.searchByThread('terminal:daily')).toEqual([]);
    const episodes = await store.searchByThread(first.createdEpisodes[0].id);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      id: first.createdEpisodes[0].id,
      threadId: first.createdEpisodes[0].id,
      startedAt: '2026-04-01T10:00:00.000Z',
      endedAt: '2026-04-01T10:02:00.000Z',
    });
    // The tail entry remains unclaimed and available for a later pass.
    expect(await store.listEpisodeMessageClaims({
      claimKeys: ['l0-message:terminal:daily:3'],
    })).toEqual([]);
  });

  it('skips claimed turns on a second pass instead of producing a partially overlapping episode (16:51/16:52 regression)', async () => {
    const store = makeStore();
    // First pass: seven messages from 16:45 to 16:51 become one episode.
    let entries = [
      entry(1, '2026-04-01T16:45:00.000Z', 'user', 'Garden irrigation valve calibration for the raised beds needs a schedule.'),
      entry(2, '2026-04-01T16:46:00.000Z', 'assistant', 'Irrigation valve calibration schedule drafted for the raised beds.'),
      entry(3, '2026-04-01T16:47:00.000Z', 'user', 'Include the drip line pressure readings in the calibration.'),
      entry(4, '2026-04-01T16:48:00.000Z', 'assistant', 'Drip line pressure readings folded into the calibration plan.'),
      entry(5, '2026-04-01T16:49:00.000Z', 'user', 'Also check the rain sensor bypass wiring before calibration.'),
      entry(6, '2026-04-01T16:50:00.000Z', 'assistant', 'Rain sensor bypass wiring check added ahead of calibration.'),
      entry(7, '2026-04-01T16:51:00.000Z', 'user', 'Great, lock in the irrigation calibration plan as discussed.'),
    ];
    const synthesizer = new EpisodicSynthesizer(store, {
      getRecentMessages: () => entries,
    });

    const first = await synthesizer.run({ sessionId: 'terminal:daily' });
    expect(first.createdEpisodes).toHaveLength(1);
    const firstEpisode = first.createdEpisodes[0];
    expect(firstEpisode.startedAt).toBe('2026-04-01T16:45:00.000Z');
    expect(firstEpisode.endedAt).toBe('2026-04-01T16:51:00.000Z');

    // One minute later a second pass re-scans a window that partially
    // overlaps the first episode plus two new messages on an unrelated
    // topic, so the theme-gated overlap-merge heuristic would not fire and
    // the old behavior produced a second episode re-covering 16:45-16:51.
    entries = [
      ...entries,
      entry(8, '2026-04-01T16:52:00.000Z', 'user', 'Switching topics: birthday cake flavors for the weekend party?'),
      entry(9, '2026-04-01T16:52:30.000Z', 'assistant', 'Chocolate hazelnut and lemon curd both work for the weekend party.'),
    ];
    const second = await synthesizer.run({ sessionId: 'terminal:daily' });

    expect(second.claimedEntriesSkipped).toBe(7);
    expect(second.consideredEntries).toBe(2);
    expect(second.createdEpisodes).toHaveLength(1);
    const secondEpisode = second.createdEpisodes[0];
    expect(secondEpisode.startedAt).toBe('2026-04-01T16:52:00.000Z');
    expect(secondEpisode.endedAt).toBe('2026-04-01T16:52:30.000Z');

    // No live episode overlaps another live episode's claimed messages.
    const firstClaims = await store.listEpisodeMessageClaims({ episodeId: firstEpisode.id, status: 'active' });
    const secondClaims = await store.listEpisodeMessageClaims({ episodeId: secondEpisode.id, status: 'active' });
    expect(firstClaims.map(claim => claim.claimKey).sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map(id => `l0-message:terminal:daily:${id}`),
    );
    expect(secondClaims.map(claim => claim.claimKey).sort()).toEqual([
      'l0-message:terminal:daily:8',
      'l0-message:terminal:daily:9',
    ]);

    // DB-level invariant: no source message is actively claimed twice.
    const claimCounts = new Map<string, number>();
    for (const claim of pool.messageClaims.values()) {
      if (claim.status !== 'active') continue;
      claimCounts.set(claim.claim_key, (claimCounts.get(claim.claim_key) ?? 0) + 1);
    }
    const duplicates = [...claimCounts.entries()].filter(([, count]) => count > 1);
    expect(duplicates).toEqual([]);
  });

  it('synthesizes a month-long trip plan as linked bounded episodes instead of one aggregate memory', async () => {
    const store = makeStore();
    const sessionReader = {
      getRecentMessages: () => [
        entry(
          101,
          '2026-04-01T09:00:00.000Z',
          'user',
          'Sicily trip planning kickoff: Palermo flights, flexible dates, and a month-long planning arc.',
        ),
        entry(
          102,
          '2026-04-01T09:03:00.000Z',
          'assistant',
          'I captured the Sicily trip kickoff and Palermo flight constraints as the first planning step.',
        ),
        entry(
          103,
          '2026-04-10T19:00:00.000Z',
          'user',
          'Sicily trip planning update: compare Palermo hotels and keep this linked to the earlier flight plan.',
        ),
        entry(
          104,
          '2026-04-10T19:04:00.000Z',
          'assistant',
          'The Sicily hotel decision stays connected to Palermo flights without merging the whole month.',
        ),
        entry(
          105,
          '2026-04-20T13:00:00.000Z',
          'user',
          'Sicily trip planning checkpoint: book train day trips from Palermo to Cefalu.',
        ),
        entry(
          106,
          '2026-04-20T13:05:00.000Z',
          'assistant',
          'I linked the Cefalu day-trip plan to the prior Sicily travel decisions.',
        ),
        entry(
          107,
          '2026-04-30T20:00:00.000Z',
          'user',
          'Sicily trip planning final pass: packing, airport timing, and what changed since Palermo flights.',
        ),
        entry(
          108,
          '2026-04-30T20:06:00.000Z',
          'assistant',
          'The final Sicily packing pass remains a separate waypoint with references back to the month arc.',
        ),
      ],
    };
    const synthesizer = new EpisodicSynthesizer(store, sessionReader, {
      gapSplitMinutes: 45,
      maxEpisodesPerRun: 10,
      transcriptMessageLimit: 20,
      // The segmenter names the trip the same way each time: that label, not the
      // shared words, makes the four conversations one topic (kwt13).
      topicSegmentation: {
        enabled: true,
        llmProvider: {
          complete: async () => ({
            content: JSON.stringify({
              segments: [{ start_index: 0, end_index: 1, topic: 'Sicily trip planning follow-up', status: 'closed' }],
            }),
            toolCalls: [],
            model: 'test-model',
            inputTokens: 0,
            outputTokens: 0,
            stopReason: 'stop',
          }),
        },
      },
    });

    const result = await synthesizer.run({
      sessionId: 'terminal:trip-month',
      sourceMessageId: 'turn:108',
    });

    expect(result.consideredEntries).toBe(8);
    expect(result.createdEpisodes).toHaveLength(4);
    expect(result.linkedArcs).toHaveLength(3);
    expect(result.linkedArcs.map(arc => arc.arcKind)).toEqual(['continuation', 'continuation', 'continuation']);

    // apq0: the four episodes seed singleton threads, then the three
    // continuation arcs union them into ONE bounded topic thread — decoupled
    // from the session id and represented by the min episode id. The old
    // session-keyed mega-thread ('terminal:trip-month') no longer exists.
    expect(await store.searchByThread('terminal:trip-month', { limit: 10 })).toEqual([]);
    const allEpisodes = await store.searchByTime({
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-05-01T00:00:00.000Z',
      limit: 50,
    });
    expect(allEpisodes).toHaveLength(4);
    const distinctThreads = new Set(allEpisodes.map(episode => episode.threadId));
    expect(distinctThreads.size).toBe(1);
    const topicThreadId = [...distinctThreads][0];
    const expectedRepresentative = [...allEpisodes.map(episode => episode.id)].sort()[0];
    expect(topicThreadId).toBe(expectedRepresentative);
    expect(topicThreadId).not.toBe('terminal:trip-month');
    const episodes = await store.searchByThread(topicThreadId as string, { limit: 10 });
    expect(episodes).toHaveLength(4);
    expect(episodes.map(episode => episode.startedAt.slice(0, 10))).toEqual([
      '2026-04-01',
      '2026-04-10',
      '2026-04-20',
      '2026-04-30',
    ]);
    expect(episodes.every(episode => episode.startedAt.slice(0, 10) === episode.endedAt.slice(0, 10)))
      .toBe(true);
    expect(episodes.every(episode => episode.spanRefs.length === 1)).toBe(true);
    expect(episodes.flatMap(episode => episode.spanRefs.map(ref => ref.startTurnId))).toEqual([
      '00000000-0000-7000-a000-000000000101',
      '00000000-0000-7000-a000-000000000103',
      '00000000-0000-7000-a000-000000000105',
      '00000000-0000-7000-a000-000000000107',
    ]);
    expect(episodes.some(episode => (
      episode.startedAt === '2026-04-01T09:00:00.000Z'
      && episode.endedAt === '2026-04-30T20:06:00.000Z'
    ))).toBe(false);
  });

});

describe('EpisodicSynthesizer contextual topic cutting (E5.4)', () => {
  let pool: FakeEpisodicPool;

  const SESSION_ID = 'terminal:daily';
  const WATERMARK_SCOPE = {
    processor: 'episodic_synthesis',
    sourceRef: SESSION_ID,
    channelId: SESSION_ID,
    threadId: SESSION_ID,
    sessionId: SESSION_ID,
  };

  function makeStore(): PostgresEpisodicStore {
    pool = new FakeEpisodicPool();
    return new PostgresEpisodicStore(pool as unknown as Pool, {
      now: () => new Date('2026-04-02T08:00:00.000Z'),
    });
  }

  function entryTimestamp(id: number): string {
    return new Date(Date.parse('2026-04-01T10:00:00.000Z') + (id - 1) * 120_000).toISOString();
  }

  function turnId(id: number): string {
    return `00000000-0000-7000-a000-${String(id).padStart(12, '0')}`;
  }

  function entry(id: number, role: SessionEntry['role'], content: string): SessionEntry {
    return {
      id,
      channelId: SESSION_ID,
      role,
      content,
      authorId: role === 'user' ? 'contact:morgan' : 'assistant:psfn',
      authorName: role === 'user' ? 'Morgan' : 'PSFN',
      timestamp: Date.parse(entryTimestamp(id)),
      metadata: JSON.stringify({
        turn: {
          schemaVersion: 1,
          turnId: turnId(id),
          requestId: `request:${id}`,
          role,
        },
      }),
    };
  }

  /** Eight turns on topic A followed by two turns opening topic B. */
  function eightPlusTwoEntries(): SessionEntry[] {
    const topicA = [
      'Please debug the atlas project scheduler tests.',
      'I found the atlas scheduler failure and will patch the retry loop.',
      'Does the atlas patch also cover the watchdog timer?',
      'Yes, the atlas watchdog timer now resets after each retry.',
      'Run the atlas scheduler suite again with the patch applied.',
      'The atlas scheduler suite is green after the retry patch.',
      'Great, prepare the atlas patch summary for review.',
      'The atlas patch summary is drafted and ready for review.',
    ];
    const topicB = [
      'Different question: what should we cook for dinner tonight?',
      'Maybe pasta with roasted tomatoes — do we have basil left?',
    ];
    return [
      ...topicA.map((content, index) => entry(index + 1, index % 2 === 0 ? 'user' : 'assistant', content)),
      ...topicB.map((content, index) => entry(index + 9, index % 2 === 0 ? 'user' : 'assistant', content)),
    ];
  }

  function segmentsJson(segments: Array<Record<string, unknown>>): string {
    return JSON.stringify({ segments });
  }

  function queuedSegmentationProvider(
    responses: string[],
  ): Pick<LLMProviderPort, 'complete'> & { callCount: () => number } {
    let calls = 0;
    return {
      callCount: () => calls,
      complete: async () => {
        calls += 1;
        const next = responses.shift();
        if (next === undefined) {
          throw new Error('unexpected extra segmentation call');
        }
        return {
          content: next,
          toolCalls: [],
          model: 'test-model',
          inputTokens: 0,
          outputTokens: 0,
          stopReason: 'stop',
        };
      },
    };
  }

  it('holds back the unfinished trailing topic: 8+2 yields one topic-A episode, 2 turns unclaimed', async () => {
    const store = makeStore();
    const entries = eightPlusTwoEntries();
    const provider = queuedSegmentationProvider([
      segmentsJson([
        { start_index: 0, end_index: 7, topic: 'atlas scheduler debugging', status: 'closed' },
        { start_index: 8, end_index: 9, topic: 'dinner planning', status: 'open' },
      ]),
    ]);
    const events: EpisodeSegmentationEvent[] = [];
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: {
        enabled: true,
        llmProvider: provider,
        onEvent: event => events.push(event),
        now: () => 1_000,
      },
    });

    const result = await synthesizer.run({ sessionId: SESSION_ID, sourceMessageId: 'turn:10' });

    expect(result.createdEpisodes).toHaveLength(1);
    expect(result.candidateEpisodeCount).toBe(1);
    expect(result.heldBackEntryCount).toBe(2);
    expect(result.segmentationFailedChunkCount).toBe(0);
    expect(result.createdEpisodes[0].spanRefs[0]).toMatchObject({
      startTurnId: turnId(1),
      endTurnId: turnId(8),
    });

    // Only the eight topic-A turns are claimed; the held B turns stay free.
    const claims = await store.listEpisodeMessageClaims({ status: 'active' });
    expect(claims.map(claim => claim.claimKey).sort()).toEqual(
      entries.slice(0, 8).map(sessionEntryClaimKey).sort(),
    );

    // Watermark stays behind the held turns so the next pass still sees them.
    const watermark = await store.getProcessingWatermark(WATERMARK_SCOPE);
    expect(watermark?.processedEndedAt).toBe(entryTimestamp(8));

    expect(events).toEqual([
      expect.objectContaining({
        outcome: 'segmented',
        segmentCount: 2,
        chunkEntryCount: 10,
        heldBackEntryCount: 2,
        timestamp: 1_000,
      }),
    ]);
    expect(provider.callCount()).toBe(1);
  });

  it('claims held turns when the next pass processes the continued topic', async () => {
    const store = makeStore();
    const firstPass = eightPlusTwoEntries();
    const continuation = [
      ...firstPass,
      entry(11, 'user', 'Basil is in the fridge; pasta with roasted tomatoes it is.'),
      entry(12, 'assistant', 'Pasta plan settled — roasting the tomatoes at seven.'),
    ];
    let current = firstPass;
    const provider = queuedSegmentationProvider([
      segmentsJson([
        { start_index: 0, end_index: 7, topic: 'atlas scheduler debugging', status: 'closed' },
        { start_index: 8, end_index: 9, topic: 'dinner planning', status: 'open' },
      ]),
      segmentsJson([
        { start_index: 0, end_index: 3, topic: 'dinner planning', status: 'closed' },
      ]),
    ]);
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => current }, {
      topicSegmentation: { enabled: true, llmProvider: provider },
    });

    const first = await synthesizer.run({ sessionId: SESSION_ID });
    expect(first.heldBackEntryCount).toBe(2);

    current = continuation;
    const second = await synthesizer.run({ sessionId: SESSION_ID });

    // Claimed topic-A turns are dropped up front; the held B turns join the
    // continuation and become one dinner-planning episode.
    expect(second.claimedEntriesSkipped).toBe(8);
    expect(second.createdEpisodes).toHaveLength(1);
    expect(second.heldBackEntryCount).toBe(0);
    expect(second.createdEpisodes[0].spanRefs[0]).toMatchObject({
      startTurnId: turnId(9),
      endTurnId: turnId(12),
    });

    const claims = await store.listEpisodeMessageClaims({ status: 'active' });
    expect(claims).toHaveLength(12);
    const episodeByClaimKey = new Map(claims.map(claim => [claim.claimKey, claim.episodeId]));
    expect(episodeByClaimKey.get(sessionEntryClaimKey(firstPass[8]))).toBe(second.createdEpisodes[0].id);
    expect(episodeByClaimKey.get(sessionEntryClaimKey(firstPass[9]))).toBe(second.createdEpisodes[0].id);
  });

  it('fails closed on malformed segmentation output: nothing written, nothing claimed, watermark untouched', async () => {
    const store = makeStore();
    const entries = eightPlusTwoEntries();
    const events: EpisodeSegmentationEvent[] = [];
    const provider = queuedSegmentationProvider([
      'Topic A covers debugging and then the conversation moves to dinner planning.',
      'Still prose: debugging first, then dinner.',
    ]);
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: {
        enabled: true,
        llmProvider: provider,
        onEvent: event => events.push(event),
      },
    });

    const result = await synthesizer.run({ sessionId: SESSION_ID });

    expect(result.createdEpisodes).toHaveLength(0);
    expect(result.candidateEpisodeCount).toBe(0);
    expect(result.segmentationFailedChunkCount).toBe(1);
    expect(result.heldBackEntryCount).toBe(0);
    expect(await store.listEpisodeMessageClaims({ status: 'active' })).toHaveLength(0);
    expect(await store.getProcessingWatermark(WATERMARK_SCOPE)).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        chunkEntryCount: 10,
        error: expect.stringContaining('after one corrective retry'),
      }),
    ]);
    // The validator's own message is carried to the lane's durable failure record.
    expect(result.segmentationFailure?.message).toContain('segmentation response contains no JSON object');
    expect(provider.callCount()).toBe(2);
  });

  it('episodizes a chunk whose proposal leaves the tail uncovered and over-runs the label cap (iu7v0)', async () => {
    const store = makeStore();
    const entries = eightPlusTwoEntries();
    const events: EpisodeSegmentationEvent[] = [];
    // Both production validator failures in one proposal; the same response
    // previously failed the chunk on every pass.
    const provider = queuedSegmentationProvider([
      segmentsJson([
        { start_index: 0, end_index: 7, topic: `atlas scheduler debugging ${'and patch review '.repeat(6)}`, status: 'closed' },
        { start_index: 8, end_index: 8, topic: 'dinner planning', status: 'closed' },
      ]),
    ]);
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: { enabled: true, llmProvider: provider, onEvent: event => events.push(event) },
    });

    const result = await synthesizer.run({ sessionId: SESSION_ID });

    expect(result.segmentationFailedChunkCount).toBe(0);
    expect(result.segmentationFailure).toBeUndefined();
    // The extended final segment now covers the previously uncovered turn 10.
    expect(result.createdEpisodes.map(episode => episode.spanRefs[0])).toEqual([
      expect.objectContaining({ startTurnId: turnId(1), endTurnId: turnId(8) }),
      expect.objectContaining({ startTurnId: turnId(9), endTurnId: turnId(10) }),
    ]);
    expect(await store.listEpisodeMessageClaims({ status: 'active' })).toHaveLength(10);
    expect(events).toEqual([
      expect.objectContaining({
        outcome: 'segmented',
        segmentCount: 2,
        repairs: expect.arrayContaining(['topic_truncated', 'trailing_gap_extended']),
      }),
    ]);
    expect(provider.callCount()).toBe(1);
  });

  it('caps materialized episodes per run; uncapped segments stay unclaimed for the next pass', async () => {
    const store = makeStore();
    const entries = eightPlusTwoEntries();
    const provider = queuedSegmentationProvider([
      segmentsJson([
        { start_index: 0, end_index: 7, topic: 'atlas scheduler debugging', status: 'closed' },
        { start_index: 8, end_index: 9, topic: 'dinner planning', status: 'closed' },
      ]),
    ]);
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      maxEpisodesPerRun: 1,
      topicSegmentation: { enabled: true, llmProvider: provider },
    });

    const result = await synthesizer.run({ sessionId: SESSION_ID });

    expect(result.createdEpisodes).toHaveLength(1);
    expect(result.candidateEpisodeCount).toBe(1);
    const claims = await store.listEpisodeMessageClaims({ status: 'active' });
    expect(claims.map(claim => claim.claimKey).sort()).toEqual(
      entries.slice(0, 8).map(sessionEntryClaimKey).sort(),
    );
    const watermark = await store.getProcessingWatermark(WATERMARK_SCOPE);
    expect(watermark?.processedEndedAt).toBe(entryTimestamp(8));
  });

  it('never calls the provider when segmentation is disabled (deterministic regression)', async () => {
    const store = makeStore();
    const entries = eightPlusTwoEntries();
    const provider = queuedSegmentationProvider([]);
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: { enabled: false, llmProvider: provider },
    });

    const result = await synthesizer.run({ sessionId: SESSION_ID });

    expect(provider.callCount()).toBe(0);
    expect(result.createdEpisodes).toHaveLength(1);
    expect(result.heldBackEntryCount).toBe(0);
    expect(result.segmentationFailedChunkCount).toBe(0);
    // Deterministic cutting keeps the whole 10-turn chunk as one episode.
    expect(await store.listEpisodeMessageClaims({ status: 'active' })).toHaveLength(10);
  });

  it('fails closed at construction when segmentation is enabled without a provider', () => {
    const store = makeStore();
    expect(() => new EpisodicSynthesizer(store, { getRecentMessages: () => [] }, {
      topicSegmentation: { enabled: true },
    })).toThrow('no LLM provider');
  });

  it('does not create or extend an episode when a concurrent claim conflict occurs (mlwk.49)', async () => {
    const realStore = makeStore();
    const entries = eightPlusTwoEntries();
    const conflictingKey = sessionEntryClaimKey(entries[0]);

    // A decoy episode dated far from the candidate window so it is never a
    // consolidation target; it exists only to hold a conflicting claim.
    const decoyEpisode = {
      id: 'episode:decoy',
      title: 'Unrelated earlier episode',
      landmark: 'A separate exchange that already owns one source message.',
      startedAt: '2026-01-01T10:00:00.000Z',
      endedAt: '2026-01-01T10:05:00.000Z',
      threadId: 'other:thread',
      channelId: 'other:thread',
      participantContactIds: ['contact:tester'],
      salience: { score: 0.5, novelty: 0.3, emotionalIntensity: 0.2 },
      affect: { labels: [] },
      themes: ['unrelated'],
      spanRefs: [{
        spanId: 'span-decoy',
        threadId: 'other:thread',
        channelId: 'other:thread',
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:05:00.000Z',
      }],
      artifactRefs: [],
      provenanceRefs: [{ kind: 'l0_span' as const, refId: 'span-decoy' }],
    };

    // Simulate concurrent channel activity: another episode claims one of the
    // candidate's source messages AFTER the run's initial claimed-entry filter
    // but before this candidate is persisted. getEpisode is first called at the
    // top of processCandidateGroup, so we inject the concurrent claim there.
    let injected = false;
    const store = new Proxy(realStore, {
      get(target, prop, receiver) {
        if (prop === 'getEpisode') {
          return (id: string) => {
            if (!injected) {
              injected = true;
              void target.createEpisode(decoyEpisode);
              void target.claimEpisodeMessages({
                episodeId: decoyEpisode.id,
                sessionId: SESSION_ID,
                claims: [{ claimKey: conflictingKey, turnId: turnId(1), channelId: SESSION_ID }],
              });
            }
            return target.getEpisode(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as EpisodicStorePort;

    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: { enabled: false },
    });

    await expect(synthesizer.run({ sessionId: SESSION_ID, sourceMessageId: 'turn:10' }))
      .rejects.toThrow('already claimed by episode');

    // No candidate episode was created in the candidate's window: the conflict
    // aborted the run before any episode mutation persisted.
    const candidateWindow = await realStore.searchByTime({
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-04-01T23:59:59.999Z',
    });
    expect(candidateWindow).toHaveLength(0);
    expect(await realStore.listEpisodeCandidateDecisions({ limit: 100 })).toHaveLength(0);
    // Only the decoy's own claim exists; no claims were written for a candidate.
    const activeClaims = await realStore.listEpisodeMessageClaims({ status: 'active' });
    expect(activeClaims).toHaveLength(1);
    expect(activeClaims[0].episodeId).toBe('episode:decoy');
  });

  it('does not advance the processed watermark span when the decision write fails (mlwk.8)', async () => {
    const realStore = makeStore();
    // Inject a durable failure into the candidate-decision write only; every
    // other store operation delegates to the real in-memory store.
    const store = new Proxy(realStore, {
      get(target, prop, receiver) {
        if (prop === 'writeEpisodeCandidateDecision') {
          return () => {
            throw new Error('injected candidate-decision write failure');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as EpisodicStorePort;

    const entries = eightPlusTwoEntries();
    const synthesizer = new EpisodicSynthesizer(store, { getRecentMessages: () => entries }, {
      topicSegmentation: { enabled: false },
    });

    await expect(synthesizer.run({ sessionId: SESSION_ID, sourceMessageId: 'turn:10' }))
      .rejects.toThrow('injected candidate-decision write failure');

    // No decision was persisted, so the span must not be marked processed.
    expect(await realStore.listEpisodeCandidateDecisions({ limit: 100 })).toHaveLength(0);

    // The watermark row exists (it is the decision's FK target) but its
    // processed span was NOT advanced to cover the candidate: a later run must
    // still reconsider these turns rather than treat them as already processed.
    const watermark = await realStore.getProcessingWatermark(WATERMARK_SCOPE);
    expect(watermark).toBeDefined();
    expect(Date.parse(watermark!.processedEndedAt)).toBeLessThan(Date.parse(entryTimestamp(10)));
    expect(watermark!.processedEndedAt).toBe(entryTimestamp(1));
  });
});
