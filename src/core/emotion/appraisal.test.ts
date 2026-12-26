import { describe, expect, it, vi, type Mock } from 'vitest';
import type { LLMProviderPort } from '../agent/contracts.js';
import type { CompletionPurpose, LLMContext, LLMResponse } from '../../shared/contracts/runtime.js';
import { EmotionAppraisal } from './appraisal.js';
import { projectEmotionAppraisalState } from './appraisal-state.js';
import {
  parseNarrativeAppraisalDriftDecision,
  type NarrativeAppraisalDriftDecision,
} from './narrative-appraisal-drift.js';
import type { EmotionStateSnapshot } from './state.js';
import { InternalStateComputer } from '../self-model/state.js';
import {
  buildSystemPromptCacheBoundaries,
  verifySystemPromptCacheBoundaries,
} from '../../primitives/llm/prompt-cache.js';

const TEST_NOW_MS = 1_780_000_000_000;

function makeSnapshot(
  overrides?: Partial<EmotionStateSnapshot>,
): EmotionStateSnapshot {
  return {
    vad: { valence: 0, arousal: 0, dominance: 0 },
    mood: { valence: 0, arousal: 0, dominance: 0 },
    discrete: {},
    confidence: 0.5,
    ...overrides,
  };
}

function makeMockProvider(responses: string[]): { provider: LLMProviderPort; complete: Mock<LLMProviderPort['complete']> } {
  let index = 0;
  const complete = vi.fn(async (
    _context: LLMContext,
    _purpose: CompletionPurpose,
  ) => {
    const fallback = responses.length > 0 ? responses[responses.length - 1] : 'default appraisal';
    const content = responses[index] ?? fallback;
    index += 1;
    return {
      content,
      toolCalls: [],
      model: 'test-model',
      inputTokens: 10,
      outputTokens: 20,
      stopReason: 'stop',
    } satisfies LLMResponse;
  });
  return {
    provider: {
      stream: vi.fn(async () => ({
        content: '',
        toolCalls: [],
        model: 'test-model',
        inputTokens: 0,
        outputTokens: 0,
        stopReason: 'stop',
      })),
      complete,
    },
    complete,
  };
}

function makeInternalState() {
  return new InternalStateComputer().computeState({
    emotionState: makeSnapshot({
      vad: { valence: 0.2, arousal: 0.3, dominance: 0.1 },
      mood: { valence: 0.15, arousal: 0.25, dominance: 0.08 },
      discrete: { joy: 0.7, trust: 0.6 },
      confidence: 0.8,
    }),
    activeConcerns: [{
      id: 'concern-1',
      text: 'Follow up with user',
      priority: 'high',
      source: 'agent',
      createdAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-03-02T00:00:00.000Z',
    }],
    trustLevel: 'trusted',
    contactId: 'contact-1',
    sessionMetrics: {
      userMessageText: 'hello',
      responseText: 'I can help with that.',
      toolCallCount: 0,
      recentTurnCount: 3,
      lastSeenDeltaSeconds: 120,
    },
  });
}

describe('EmotionAppraisal', () => {
  it('never appraises stable state merely because more turns elapsed', async () => {
    const { provider, complete } = makeMockProvider(['Unexpected periodic appraisal']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
    });

    const results = [];
    for (let turn = 0; turn < 6; turn += 1) {
      results.push(await appraisal.maybeAppraise({
        sessionId: 'session-a',
        currentEmotion: makeSnapshot({
          vad: { valence: 0.1, arousal: 0.1, dominance: 0.1 },
        }),
        recentMessages: [{ role: 'user', content: `stable turn ${turn}` }],
      }));
    }

    expect(results.every(result => result.appraised === false)).toBe(true);
    expect(complete).not.toHaveBeenCalled();
    expect(appraisal.getChain('session-a')).toHaveLength(0);
  });

  it('emits a typed appraisal gate event on skip and on run (jpvd.4)', async () => {
    const { provider } = makeMockProvider(['Drift appraisal summary']);
    const events: Array<{ outcome: string; reason: string; inputs: Record<string, number | string> }> = [];
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
      onGateEvent: (event) => events.push({
        outcome: event.outcome,
        reason: event.reason,
        inputs: event.inputs,
      }),
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-g',
      currentEmotion: makeSnapshot({
        vad: { valence: 0.1, arousal: 0.1, dominance: 0.1 },
      }),
      recentMessages: [{ role: 'user', content: 'hi' }],
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-g',
      currentEmotion: makeSnapshot({
        vad: { valence: 0.5, arousal: 0.1, dominance: 0.1 },
      }),
      recentMessages: [{ role: 'user', content: 'hi again' }],
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ outcome: 'skipped', reason: 'baseline_seeded' });
    expect(events[0].inputs.turnsSinceLast).toBe(1);
    expect(events[1]).toMatchObject({ outcome: 'ran', reason: 'vad_shift' });
    expect(events[1].inputs.turnsSinceLast).toBe(2);
  });

  it('triggers appraisal immediately on significant VAD shift', async () => {
    const { provider } = makeMockProvider(['Shift appraisal summary']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
    });

    const first = await appraisal.maybeAppraise({
      sessionId: 'session-shift',
      currentEmotion: makeSnapshot(),
      recentMessages: [{ role: 'user', content: 'neutral' }],
    });
    const second = await appraisal.maybeAppraise({
      sessionId: 'session-shift',
      currentEmotion: makeSnapshot({
        vad: { valence: 0.45, arousal: 0.1, dominance: 0 },
      }),
      recentMessages: [{ role: 'user', content: 'I am upset now' }],
    });

    expect(first.appraised).toBe(false);
    expect(second.appraised).toBe(true);
    expect(second.trigger).toBe('vad_shift');
    expect(second.delta).toBeGreaterThanOrEqual(0.45);
  });

  it('fails closed after restart by seeding a reference snapshot without an appraisal', async () => {
    const { provider, complete } = makeMockProvider(['Unexpected restart appraisal']);
    const restarted = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
    });

    const result = await restarted.maybeAppraise({
      sessionId: 'session-restart',
      currentEmotion: makeSnapshot({
        vad: { valence: 0.9, arousal: 0.8, dominance: 0.7 },
      }),
      recentMessages: [{ role: 'user', content: 'first turn after restart' }],
    });

    expect(result.appraised).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('persists one qualifying drift decision and deduplicates it across worker restart', async () => {
    const schedulerProvider = makeMockProvider(['Unexpected scheduler call']);
    const scheduler = new EmotionAppraisal({
      llmProvider: schedulerProvider.provider,
      vadDeltaThreshold: 0.2,
    });
    const baseline = projectEmotionAppraisalState(makeInternalState());
    baseline.emotional.vad = { valence: 0, arousal: 0, dominance: 0 };
    const target = structuredClone(baseline);
    target.emotional.vad = { valence: 0.5, arousal: 0.1, dominance: 0 };

    expect(scheduler.reserveNarrativeAppraisal({
      sessionId: 'session-durable-drift',
      turnId: 'turn-1',
      appraisalState: baseline,
      now: TEST_NOW_MS,
    })).toBeNull();
    const decision = scheduler.reserveNarrativeAppraisal({
      sessionId: 'session-durable-drift',
      turnId: 'turn-2',
      appraisalState: target,
      now: TEST_NOW_MS + 1,
    });
    expect(decision).toMatchObject({
      mode: 'drift_only',
      baselineVad: baseline.emotional.vad,
      targetVad: target.emotional.vad,
      vadDelta: 0.5,
      threshold: 0.2,
    });
    expect(scheduler.reserveNarrativeAppraisal({
      sessionId: 'session-durable-drift',
      turnId: 'turn-3',
      appraisalState: target,
      now: TEST_NOW_MS + 2,
    })).toBeNull();
    expect(schedulerProvider.complete).not.toHaveBeenCalled();

    const workerProvider = makeMockProvider(['Durable drift appraisal']);
    const restartedWorker = new EmotionAppraisal({
      llmProvider: workerProvider.provider,
      vadDeltaThreshold: 0.2,
    });
    const run = () => restartedWorker.maybeAppraise({
      sessionId: 'session-durable-drift',
      turnId: 'turn-2',
      appraisalState: target,
      driftDecision: decision!,
      recentMessages: [{ role: 'user' as const, content: 'bounded source turn' }],
      now: TEST_NOW_MS + 3,
    });

    await expect(run()).resolves.toMatchObject({ appraised: true, trigger: 'vad_shift' });
    await expect(run()).resolves.toMatchObject({ appraised: false });
    expect(workerProvider.complete).toHaveBeenCalledTimes(1);
  });

  it('runs a queued decision after a restart until a newer mood is appraised (qph02)', async () => {
    const { provider, complete } = makeMockProvider(['Queued shift', 'Newer shift']);
    const restarted = new EmotionAppraisal({ llmProvider: provider, vadDeltaThreshold: 0.2 });
    const moodAt = (valence: number) => {
      const state = projectEmotionAppraisalState(makeInternalState());
      state.emotional.vad = { valence, arousal: 0, dominance: 0 };
      return state;
    };
    const queuedDecision = parseNarrativeAppraisalDriftDecision({
      schemaVersion: 1,
      mode: 'drift_only',
      baselineVad: { valence: 0, arousal: 0, dominance: 0 },
      targetVad: { valence: -0.5, arousal: 0, dominance: 0 },
      vadDelta: 0.5,
      threshold: 0.2,
    });
    const runQueued = () => restarted.maybeAppraise({
      sessionId: 'session-restart-queued',
      turnId: 'turn-queued',
      appraisalState: moodAt(-0.5),
      driftDecision: queuedDecision,
      recentMessages: [{ role: 'user' as const, content: 'bounded source turn' }],
      now: TEST_NOW_MS + 1,
    });

    // The first turn after the restart only seeds a reference.
    expect(restarted.reserveNarrativeAppraisal({
      sessionId: 'session-restart-queued',
      turnId: 'turn-first',
      appraisalState: moodAt(0.1),
      now: TEST_NOW_MS,
    })).toBeNull();
    await expect(runQueued()).resolves.toMatchObject({ appraised: true });

    const newer = restarted.reserveNarrativeAppraisal({
      sessionId: 'session-restart-queued',
      turnId: 'turn-newer',
      appraisalState: moodAt(0.4),
      now: TEST_NOW_MS + 2,
    });
    // Measured from the appraised mood, not from the seeded one.
    expect(newer).toMatchObject({ baselineVad: queuedDecision.targetVad, vadDelta: 0.9 });
    await expect(restarted.maybeAppraise({
      sessionId: 'session-restart-queued',
      turnId: 'turn-newer',
      appraisalState: moodAt(0.4),
      driftDecision: newer!,
      recentMessages: [{ role: 'user' as const, content: 'newer source turn' }],
      now: TEST_NOW_MS + 3,
    })).resolves.toMatchObject({ appraised: true });
    await expect(runQueued()).resolves.toMatchObject({ appraised: false });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  describe('shifts of turns that end while an earlier appraisal still waits', () => {
    /** One session whose turns end a second apart; `run` is the job of a turn, whenever it gets there. */
    function createSession() {
      const complete = vi.fn(async (context: LLMContext): Promise<LLMResponse> => ({
        content: `told ${/valence=([+-]\d\.\d)/u.exec(String(context.messages[0]?.content))![1]!}`,
        toolCalls: [], model: 'test-model', inputTokens: 1, outputTokens: 1, stopReason: 'stop',
      }));
      const start = () => new EmotionAppraisal({
        llmProvider: { ...makeMockProvider([]).provider, complete },
        vadDeltaThreshold: 0.2,
      });
      let appraisal = start();
      const turns: { id: string; mood: number; decision: NarrativeAppraisalDriftDecision | null }[] = [];
      const moodAt = (valence: number) => {
        const state = projectEmotionAppraisalState(makeInternalState());
        state.emotional.vad = { valence, arousal: 0, dominance: 0 };
        return state;
      };
      return {
        complete,
        restart: () => { appraisal = start(); },
        /** Ends a turn in this mood and says whether it queued an appraisal. */
        endTurn: (mood: number): boolean => {
          const id = `turn-${String(turns.length)}`;
          const decision = appraisal.reserveNarrativeAppraisal({
            sessionId: 'session', turnId: id, appraisalState: moodAt(mood), now: TEST_NOW_MS,
          });
          turns.push({ id, mood, decision });
          return decision !== null;
        },
        run: async (index: number) => (await appraisal.maybeAppraise({
          sessionId: 'session',
          turnId: turns[index]!.id,
          appraisalState: moodAt(turns[index]!.mood),
          driftDecision: turns[index]!.decision!,
          recentMessages: [{ role: 'user' as const, content: 'bounded source turn' }],
          turnCompletedAtMs: TEST_NOW_MS + index * 1_000,
          now: TEST_NOW_MS + 90_000,
        })).appraised,
        release: (index: number) => appraisal.releaseNarrativeAppraisal({ sessionId: 'session', turnId: turns[index]!.id }),
        told: () => appraisal.getChain('session').map(entry => [entry.turnId, entry.summary]),
        toldAt: () => appraisal.getChain('session').map(entry => entry.timestamp - TEST_NOW_MS),
      };
    }

    it('tells every shift, also the way back to the mood that was told last', async () => {
      const session = createSession();
      expect([0, -0.5, -0.4, 0, 0.1].map(session.endTurn)).toEqual([false, true, false, true, false]);

      expect(await session.run(1)).toBe(true);
      expect(await session.run(3)).toBe(true);
      expect(session.told()).toEqual([['turn-1', 'told -0.5'], ['turn-3', 'told +0.0']]);
      expect(session.endTurn(0.1)).toBe(false);
    });

    it('goes on from the mood the last waiting appraisal is about while an earlier one is told', async () => {
      const session = createSession();
      [0, -0.5].forEach(session.endTurn);
      session.complete.mockImplementationOnce(async () => {
        // A turn ends in the old mood while the model writes about the new one.
        expect(session.endTurn(0)).toBe(true);
        return { content: 'told -0.5', toolCalls: [], model: 'test-model', inputTokens: 1, outputTokens: 1, stopReason: 'stop' };
      });

      expect(await session.run(1)).toBe(true);
      expect(session.endTurn(0)).toBe(false);
      expect(await session.run(2)).toBe(true);
      expect(session.told().at(-1)).toEqual(['turn-2', 'told +0.0']);
    });

    it('lets a newer shift replace one whose model call was refused (qph02)', async () => {
      const session = createSession();
      [0, -0.5].forEach(session.endTurn);
      session.complete.mockRejectedValueOnce(new Error('model budget exhausted'));
      await expect(session.run(1)).rejects.toThrow('model budget exhausted');

      // The same mood again is no newer shift. The return to the old one is:
      // she is not shaken any more when the budget opens.
      expect(session.endTurn(-0.4)).toBe(false);
      expect(session.endTurn(0)).toBe(true);

      expect(await session.run(1)).toBe(false);
      expect(await session.run(3)).toBe(true);
      expect(session.told()).toEqual([['turn-3', 'told +0.0']]);
      // The entry says when she felt it, not when the budget let her write it down.
      expect(session.toldAt()).toEqual([3_000]);
    });

    it('does not replace a refused one while its model call is asked again (qph02)', async () => {
      const session = createSession();
      [0, -0.5].forEach(session.endTurn);
      session.complete.mockRejectedValueOnce(new Error('model budget exhausted'));
      await expect(session.run(1)).rejects.toThrow('model budget exhausted');
      session.complete.mockImplementationOnce(async () => {
        expect(session.endTurn(0.5)).toBe(true);
        return { content: 'told -0.5', toolCalls: [], model: 'test-model', inputTokens: 1, outputTokens: 1, stopReason: 'stop' };
      });

      expect(await session.run(1)).toBe(true);
      expect(await session.run(2)).toBe(true);
      expect(session.told()).toEqual([['turn-1', 'told -0.5'], ['turn-2', 'told +0.5']]);
    });

    it('keeps shifts between the same two moods apart by their turns', async () => {
      const session = createSession();
      session.endTurn(0);
      session.complete.mockRejectedValue(new Error('model budget exhausted'));
      for (const [index, mood] of [-0.5, 0, -0.5].entries()) {
        expect(session.endTurn(mood)).toBe(true);
        await expect(session.run(index + 1)).rejects.toThrow('model budget exhausted');
      }
      session.complete.mockReset();
      session.complete.mockResolvedValue({
        content: 'told', toolCalls: [], model: 'test-model', inputTokens: 1, outputTokens: 1, stopReason: 'stop',
      });

      expect([await session.run(1), await session.run(2), await session.run(3)]).toEqual([false, false, true]);
      expect(session.told()).toEqual([['turn-3', 'told']]);
    });

    it('never tells an older shift after a newer one, whichever job comes first', async () => {
      const session = createSession();
      [0, -0.5, 0].forEach(session.endTurn);

      expect(await session.run(2)).toBe(true);
      // The next turn is compared with what she told, not with the job that comes too late.
      expect(session.endTurn(0)).toBe(false);
      expect(await session.run(1)).toBe(false);
      expect(await session.run(2)).toBe(false);
      expect(session.told()).toEqual([['turn-2', 'told +0.0']]);
      expect(session.complete).toHaveBeenCalledTimes(1);
    });

    it.each([
      { order: [1, 2], told: ['turn-1', 'turn-2'] },
      { order: [2, 1], told: ['turn-2'] },
    ])('runs what was queued before a restart in the order $order', async ({ order, told }) => {
      const session = createSession();
      [0, -0.5, 0].forEach(session.endTurn);
      session.restart();

      for (const index of order) await session.run(index);
      expect(session.told().map(([turnId]) => turnId)).toEqual(told);
    });

    it('forgets only the shift whose job has finally failed', async () => {
      const session = createSession();
      [0, -0.5, 0.5].forEach(session.endTurn);

      expect(session.release(1)).toBe(true);
      expect(session.release(1)).toBe(false);
      expect(session.endTurn(0.5)).toBe(false);
      expect(session.release(2)).toBe(true);
      expect(session.endTurn(0.5)).toBe(true);
      expect(session.complete).not.toHaveBeenCalled();
    });
  });

  it('rejects unknown keys nested inside durable narrative VAD snapshots', () => {
    expect(() => parseNarrativeAppraisalDriftDecision({
      schemaVersion: 1,
      mode: 'drift_only',
      baselineVad: { valence: 0, arousal: 0, dominance: 0, privateContent: 'reject me' },
      targetVad: { valence: 0.5, arousal: 0, dominance: 0 },
      vadDelta: 0.5,
      threshold: 0.2,
    })).toThrow('baselineVad contains unknown keys: privateContent');
  });

  it('spends no narrative model calls when the owner-file mode is disabled', async () => {
    const { provider, complete } = makeMockProvider(['Unexpected disabled appraisal']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      mode: 'disabled',
      vadDeltaThreshold: 0.2,
    });

    await appraisal.maybeAppraise({
      sessionId: 'session-disabled',
      currentEmotion: makeSnapshot(),
      recentMessages: [],
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-disabled',
      currentEmotion: makeSnapshot({
        vad: { valence: 0.8, arousal: 0.8, dominance: 0.8 },
      }),
      recentMessages: [],
    });

    expect(complete).not.toHaveBeenCalled();
  });

  it('bounds prompt history input and trims chain length', async () => {
    const { provider, complete } = makeMockProvider([
      'first summary',
      'second summary',
      'third summary',
    ]);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
      recentMessageCount: 2,
      maxChainEntries: 2,
    });

    const recentMessages = [
      { role: 'user' as const, content: 'old context line' },
      { role: 'assistant' as const, content: 'middle context line' },
      { role: 'user' as const, content: 'new context line' },
    ];

    await appraisal.maybeAppraise({
      sessionId: 'session-bounded',
      currentEmotion: makeSnapshot({ vad: { valence: 0.5, arousal: 0, dominance: 0 } }),
      recentMessages,
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-bounded',
      currentEmotion: makeSnapshot(),
      recentMessages,
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-bounded',
      currentEmotion: makeSnapshot({ vad: { valence: 0.5, arousal: 0, dominance: 0 } }),
      recentMessages,
    });
    await appraisal.maybeAppraise({
      sessionId: 'session-bounded',
      currentEmotion: makeSnapshot(),
      recentMessages,
    });

    const firstPrompt = complete.mock.calls[0]?.[0].messages[0]?.content as string;
    expect(firstPrompt).toContain('middle context line');
    expect(firstPrompt).toContain('new context line');
    expect(firstPrompt).not.toContain('old context line');

    const chain = appraisal.getChain('session-bounded');
    expect(chain).toHaveLength(2);
    expect(chain.map(entry => entry.summary)).toEqual(['second summary', 'third summary']);
  });

  it('fails closed when background model returns empty appraisal text', async () => {
    const { provider } = makeMockProvider(['   ']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
    });

    await appraisal.maybeAppraise({
      sessionId: 'session-empty',
      currentEmotion: makeSnapshot(),
      recentMessages: [{ role: 'user', content: 'baseline' }],
    });
    await expect(appraisal.maybeAppraise({
      sessionId: 'session-empty',
      currentEmotion: makeSnapshot({ vad: { valence: 0.5, arousal: 0, dominance: 0 } }),
      recentMessages: [{ role: 'user', content: 'hello' }],
    })).rejects.toThrow('non-empty');
  });

  it('accepts InternalState input as the primary appraisal signal', async () => {
    const { provider, complete } = makeMockProvider(['Internal-state appraisal summary']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.1,
    });

    await appraisal.maybeAppraise({
      sessionId: 'session-internal-state',
      currentEmotion: makeSnapshot(),
      recentMessages: [{ role: 'user', content: 'baseline' }],
    });
    const result = await appraisal.maybeAppraise({
      sessionId: 'session-internal-state',
      internalState: makeInternalState(),
      recentMessages: [{ role: 'user', content: 'How am I doing?' }],
    });

    expect(result.appraised).toBe(true);
    const prompt = complete.mock.calls[0]?.[0].messages[0]?.content as string;
    expect(prompt).toContain('[Internal State Signals]');
    expect(prompt).toContain('Cognitive: certainty=');
  });

  it('carries a companion-scoped static-prefix cache plan when companionId is set (d8vq.5)', async () => {
    // A pre-normalized custom system prompt so the appraisal's whitespace
    // collapse is a no-op and the boundaries are byte-predictable.
    const systemPrompt = 'You write a private first-person emotion appraisal.';
    const { provider, complete } = makeMockProvider(['Cache-plan appraisal summary']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
      companionId: '  companion-companion  ',
      systemPrompt,
    });

    await appraisal.maybeAppraise({
      sessionId: 'session-cache',
      currentEmotion: makeSnapshot(),
      recentMessages: [{ role: 'user', content: 'baseline' }],
    });
    const result = await appraisal.maybeAppraise({
      sessionId: 'session-cache',
      currentEmotion: makeSnapshot({ vad: { valence: 0.5, arousal: 0, dominance: 0 } }),
      recentMessages: [{ role: 'user', content: 'hello' }],
    });
    expect(result.appraised).toBe(true);

    const context = complete.mock.calls[0]?.[0] as {
      systemPrompt: string;
      promptCacheBoundaries?: unknown;
    };
    // The whole (static) system prompt is the cacheable prefix: both boundaries
    // are the full length, and the plan verifies against the sent prompt.
    const expected = buildSystemPromptCacheBoundaries({
      staticPrefixText: systemPrompt,
      sessionStablePrefixText: systemPrompt,
    });
    expect(context.systemPrompt).toBe(systemPrompt);
    expect(context.promptCacheBoundaries).toEqual(expected);
    expect(expected.staticPrefixChars).toBe(systemPrompt.length);
    expect(expected.sessionStablePrefixChars).toBe(systemPrompt.length);
    expect(
      verifySystemPromptCacheBoundaries(context.systemPrompt, expected),
    ).toBe(true);

    // Companion identity is folded into the correlation (outer cache scope),
    // trimmed to the normalized value.
    expect(complete.mock.calls[0]?.[2]).toMatchObject({
      correlation: { companionId: 'companion-companion' },
    });
  });

  it('offers no cache plan and no companion scope when companionId is absent (d8vq.5 fail-closed)', async () => {
    const { provider, complete } = makeMockProvider(['No-plan appraisal summary']);
    const appraisal = new EmotionAppraisal({
      llmProvider: provider,
      vadDeltaThreshold: 0.2,
    });

    await appraisal.maybeAppraise({
      sessionId: 'session-no-companion',
      currentEmotion: makeSnapshot(),
      recentMessages: [{ role: 'user', content: 'baseline' }],
    });
    const result = await appraisal.maybeAppraise({
      sessionId: 'session-no-companion',
      currentEmotion: makeSnapshot({ vad: { valence: 0.5, arousal: 0, dominance: 0 } }),
      recentMessages: [{ role: 'user', content: 'hello' }],
    });
    expect(result.appraised).toBe(true);

    const context = complete.mock.calls[0]?.[0] as { promptCacheBoundaries?: unknown };
    expect(context.promptCacheBoundaries).toBeUndefined();
    const options = complete.mock.calls[0]?.[2] as {
      correlation?: { companionId?: unknown };
    };
    expect(options.correlation?.companionId).toBeUndefined();
  });
});
