import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultDecisionBackendSettings,
  type DecisionBackendMode,
  type DecisionBackendSettings,
  type DecisionSiteSettings,
} from '../../../system/config/decision-backend-config.js';
import { createDecisionRuntime, type RemoteDecisionBackend } from '../../../primitives/llm/decision/decide.js';
import type { DecisionOutcome, DecisionRequest, DecisionSiteTrace } from '../../../primitives/llm/decision/types.js';
import type { PurrMemory } from '../types.js';
import {
  applyDecisionRelevanceRerank,
  resolveQueryIntentRetrievalMode,
  type RetrievalDecisionPort,
} from './decision-routing.js';
import type { ScoredMemory } from './types.js';
import { logger } from '../../../shared/logger.js';

function scored(id: string, score: number, type: PurrMemory['type'] = 'fact'): ScoredMemory {
  return {
    memory: {
      id,
      text: `memory ${id}`,
      type,
      importance: 0.8,
      confidence: 0.9,
      emotionalValence: 0,
      salience: 0.8,
      sourceRef: `test:${id}`,
      extractedAt: 1,
      lastAccessed: 1,
      accessCount: 0,
      tags: [],
      sensitivity: 'personal',
      similarity: 0.8,
    },
    baseScore: score,
    evidenceSupport: 1,
    contradictionPenaltyMultiplier: 1,
    explicitlyQueried: false,
    lowConfidenceSingleSourceSuppressed: false,
    quietPreferenceSuppressed: false,
    preferenceContextBoost: 1,
    evidenceSourceCount: 1,
    privacyRisk: 0,
    privacyPenalty: 0,
    privacyBreakdown: { sensitivity: 0, tagBoost: 0, sourceContextAdjustment: 0, consentBoost: 0 },
    retrievalModeExcluded: false,
    score,
  };
}

function port(
  sites: Partial<Record<'memory.rerank' | 'memory.query_intent', DecisionSiteSettings>>,
  decide: (request: DecisionRequest) => Promise<DecisionOutcome>,
  mode: DecisionBackendMode = 'jev',
): RetrievalDecisionPort & { decide: ReturnType<typeof vi.fn> } {
  return {
    decide: vi.fn(decide),
    effectiveMode: () => mode,
    siteSettings: (siteId) => sites[siteId as 'memory.rerank'],
  };
}

function nouls(values: Record<string, number>): DecisionOutcome {
  return {
    ok: true,
    answers: Object.fromEntries(Object.entries(values).map(([name, pYes]) => [name, { type: 'noul', pYes }])),
    backend: 'jev',
    probabilitySource: 'jev',
    latencyMs: 30,
  };
}

const RERANK: DecisionSiteSettings = { enabled: true, topN: 3, latencyBudgetMs: 50, blendWeight: 0.5 };
const CANDIDATES = [scored('a', 1.0), scored('b', 0.9), scored('c', 0.8), scored('d', 0.1)];
const CONTEXT = { contextText: 'what did we plan for the trip?', channelId: 'dm-1', accessScope: 'channel_participant' as const };

describe('applyDecisionRelevanceRerank', () => {
  it('makes no decision call when the site is not enabled and reports it off', async () => {
    const decisions = port({}, async () => nouls({}));
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES }))
      .resolves.toEqual({ ranked: null, trace: { outcome: 'off' } });
    const disabled = port({ 'memory.rerank': { ...RERANK, enabled: false } }, async () => nouls({}));
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions: disabled, candidates: CANDIDATES }))
      .resolves.toEqual({ ranked: null, trace: { outcome: 'off' } });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(disabled.decide).not.toHaveBeenCalled();
  });

  it('reports a skipped decision when there is nothing to rerank', async () => {
    const decisions = port({ 'memory.rerank': RERANK }, async () => nouls({}));
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES.slice(0, 1) }))
      .resolves.toEqual({ ranked: null, trace: { outcome: 'skipped' } });
    expect(decisions.decide).not.toHaveBeenCalled();
  });

  it('scores the top-N in one batched decision and reorders by the blended score', async () => {
    const decisions = port({ 'memory.rerank': RERANK }, async () => nouls({ m0: 0.1, m1: 0.5, m2: 0.95 }));
    const { ranked, trace } = await applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES });
    expect(ranked?.map((item) => item.memory.id)).toEqual(['c', 'b', 'a', 'd']);
    expect(ranked?.find((item) => item.memory.id === 'b')?.score).toBeCloseTo(0.9);
    expect(ranked?.find((item) => item.memory.id === 'd')?.score).toBe(0.1);
    expect(trace).toEqual({ outcome: 'applied', backend: 'jev', latencyMs: expect.any(Number), changed: true });

    expect(decisions.decide).toHaveBeenCalledTimes(1);
    const request = decisions.decide.mock.calls[0]?.[0] as DecisionRequest;
    expect(request.siteId).toBe('memory.rerank');
    expect(Object.keys(request.questions)).toEqual(['m0', 'm1', 'm2']);
    expect(request.state).toEqual({
      turn: 'what did we plan for the trip?',
      memories: {
        m0: { type: 'fact', text: 'memory a' },
        m1: { type: 'fact', text: 'memory b' },
        m2: { type: 'fact', text: 'memory c' },
      },
    });
  });

  it('asks about all of the top-N, also in a script that needs many tokens', async () => {
    const text = '今日はとても天気がいいので、みんなで公園に行きました。'.repeat(8).slice(0, 200);
    const candidates = Array.from({ length: 100 }, (_, index) => {
      const item = scored(`${index}`, 1 - index / 1_000);
      return { ...item, memory: { ...item.memory, text } };
    });
    const remote = vi.fn<RemoteDecisionBackend['decide']>(async ({ questions }) => (
      nouls(Object.fromEntries(Object.keys(questions).map((name) => [name, name === 'm99' ? 1 : 0.5])))
    ));
    const decisions = createDecisionRuntime({
      local: { decide: async () => nouls({}) },
      jev: { decide: remote },
      resolveSettings: () => ({
        ...createDefaultDecisionBackendSettings(),
        mode: 'jev',
        sites: { 'memory.rerank': { ...RERANK, topN: 100 } },
      }),
    });
    const { ranked, trace } = await applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates });
    expect(trace).toMatchObject({ outcome: 'applied', backend: 'jev' });
    expect(ranked?.[0]?.memory.id).toBe('99');
    expect(remote.mock.calls[0]![0].state).toEqual({
      turn: CONTEXT.contextText,
      memories: Object.fromEntries(candidates.map((_, index) => [`m${index}`, { type: 'fact', text }])),
    });
  });

  it('reports an applied rerank that kept the order as unchanged', async () => {
    const decisions = port({ 'memory.rerank': RERANK }, async () => nouls({ m0: 0.9, m1: 0.5, m2: 0.1 }));
    const { ranked, trace } = await applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES });
    expect(ranked?.map((item) => item.memory.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(trace).toMatchObject({ outcome: 'applied', changed: false });
  });

  it('falls back to lexical order on a failed decision and reports the failure', async () => {
    const decisions = port({ 'memory.rerank': RERANK }, async () => ({
      ok: false, reason: 'error', backend: 'local-fallback', latencyMs: 4,
    }));
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES })).resolves.toEqual({
      ranked: null,
      trace: { outcome: 'error', backend: 'local-fallback', failureReason: 'error', latencyMs: expect.any(Number) },
    });
  });

  it('reports a thrown decision as an error instead of swallowing it', async () => {
    const written = vi.spyOn(logger, 'write');
    const decisions = port({ 'memory.rerank': RERANK }, async () => {
      throw new Error('private failure detail');
    });
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES })).resolves.toEqual({
      ranked: null,
      trace: { outcome: 'error', failureReason: 'thrown', latencyMs: expect.any(Number) },
    });
    const warning = written.mock.calls.map(([info]) => info as Record<string, unknown>)
      .find(info => info.message === 'Retrieval decision failed; keeping the lexical result');
    written.mockRestore();
    expect(warning).toMatchObject({ level: 'warn', siteId: 'memory.rerank', channelId: 'dm-1', errorName: 'Error' });
    expect(JSON.stringify(warning)).not.toContain('private failure detail');
    expect(JSON.stringify(warning)).not.toContain('memory a');
  });

  it('enforces the latency budget, falls back, and reports the timeout', async () => {
    const decisions = port({ 'memory.rerank': { ...RERANK, latencyBudgetMs: 20 } }, () => new Promise(() => {}));
    const startedAt = Date.now();
    await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES })).resolves.toEqual({
      ranked: null,
      trace: { outcome: 'timeout', latencyMs: expect.any(Number) },
    });
    expect(Date.now() - startedAt).toBeLessThan(500);
    const request = decisions.decide.mock.calls[0]?.[0] as DecisionRequest;
    expect(request.signal?.aborted).toBe(true);
  });

  it('keeps companion self-reflection retrieval companion-private', async () => {
    const decisions = port({ 'memory.rerank': RERANK }, async () => nouls({ m0: 0.5, m1: 0.5, m2: 0.5 }), 'local');
    await applyDecisionRelevanceRerank({
      ...CONTEXT, accessScope: 'companion_self_reflection', decisions, candidates: CANDIDATES,
    });
    const request = decisions.decide.mock.calls[0]?.[0] as DecisionRequest;
    expect(request.workSpec.correlation?.telemetryVisibility).toBe('companion_private');
  });

  it.each(['companion_self_reflection', 'companion_self_creation'] as const)(
    'skips a rerank sized for the remote backend that %s retrieval may not use',
    async (accessScope) => {
      const localDecide = vi.fn(async () => nouls({ m0: 0.5 }));
      const remoteDecide = vi.fn(async () => nouls({ m0: 0.1, m1: 0.5, m2: 0.95 }));
      const decisions = createDecisionRuntime({
        local: { decide: localDecide },
        jev: { decide: remoteDecide },
        resolveSettings: () => ({
          ...createDefaultDecisionBackendSettings(),
          mode: 'jev',
          sites: { 'memory.rerank': RERANK },
        }),
      });
      await expect(applyDecisionRelevanceRerank({ ...CONTEXT, accessScope, decisions, candidates: CANDIDATES }))
        .resolves.toEqual({ ranked: null, trace: { outcome: 'skipped' } });
      expect(localDecide).not.toHaveBeenCalled();
      expect(remoteDecide).not.toHaveBeenCalled();

      await expect(applyDecisionRelevanceRerank({ ...CONTEXT, decisions, candidates: CANDIDATES }))
        .resolves.toMatchObject({ trace: { outcome: 'applied', backend: 'jev' } });
    },
  );
});

describe('resolveQueryIntentRetrievalMode', () => {
  const INTENT: DecisionSiteSettings = { enabled: true, threshold: 0.7, latencyBudgetMs: 50 };

  it('routes a time-scoped turn to temporal mode above the threshold', async () => {
    const decisions = port({ 'memory.query_intent': INTENT }, async () => nouls({ time_scoped: 0.9 }));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions, current: undefined })).resolves.toEqual({
      mode: 'temporal',
      trace: { outcome: 'applied', backend: 'jev', latencyMs: expect.any(Number), changed: true },
    });
  });

  it('leaves the mode unchanged below the threshold, on failure, or on timeout, and says which', async () => {
    const low = port({ 'memory.query_intent': INTENT }, async () => nouls({ time_scoped: 0.4 }));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions: low, current: undefined }))
      .resolves.toMatchObject({ mode: undefined, trace: { outcome: 'applied', changed: false } });
    const failing = port({ 'memory.query_intent': INTENT }, async () => {
      throw new Error('boom');
    });
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions: failing, current: undefined }))
      .resolves.toMatchObject({ mode: undefined, trace: { outcome: 'error', failureReason: 'thrown' } });
    const hanging = port({ 'memory.query_intent': { ...INTENT, latencyBudgetMs: 20 } }, () => new Promise(() => {}));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions: hanging, current: undefined }))
      .resolves.toMatchObject({ mode: undefined, trace: { outcome: 'timeout' } });
    const unusable = port({ 'memory.query_intent': INTENT }, async () => nouls({}));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions: unusable, current: undefined }))
      .resolves.toMatchObject({ mode: undefined, trace: { outcome: 'error', failureReason: 'unusable_answer' } });
  });

  it('takes an answer that came within the budget while the process was busy', async () => {
    const decisions = port({ 'memory.query_intent': { ...INTENT, latencyBudgetMs: 5 } }, () => new Promise((resolve) => {
      setImmediate(() => resolve(nouls({ time_scoped: 0.9 })));
    }));
    // Started among the immediates, so that the expired budget comes first and the waiting answer after it.
    await new Promise(resolve => setImmediate(resolve));
    const answer = resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions, current: undefined });
    const startedAt = performance.now();
    while (performance.now() - startedAt < 10) { /* busy for longer than the budget */ }
    await expect(answer).resolves.toMatchObject({ mode: 'temporal', trace: { outcome: 'applied' } });
  });

  it('never overrides an explicit or deterministic mode, and is silent when disabled', async () => {
    const decisions = port({ 'memory.query_intent': INTENT }, async () => nouls({ time_scoped: 1 }));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions, current: 'reflection' }))
      .resolves.toEqual({ mode: 'reflection', trace: { outcome: 'skipped' } });
    const off = port({}, async () => nouls({ time_scoped: 1 }));
    await expect(resolveQueryIntentRetrievalMode({ ...CONTEXT, decisions: off, current: undefined }))
      .resolves.toEqual({ mode: undefined, trace: { outcome: 'off' } });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(off.decide).not.toHaveBeenCalled();
  });
});

describe('a search asks the backend its owner chose, or nobody', () => {
  const SITES = {
    'memory.rerank': RERANK,
    'memory.query_intent': { enabled: true, threshold: 0.7, latencyBudgetMs: 50 },
  } as const;
  type Context = Omit<Parameters<typeof applyDecisionRelevanceRerank>[0], 'candidates'>;
  const STEPS = [
    ['memory.rerank', async (context: Context) => {
      const { ranked, trace } = await applyDecisionRelevanceRerank({ ...context, candidates: CANDIDATES });
      return { result: ranked?.map(item => item.memory.id), trace };
    }, ['c', 'b', 'a', 'd']],
    ['memory.query_intent', async (context: Context) => {
      const { mode, trace } = await resolveQueryIntentRetrievalMode({ ...context, current: undefined });
      return { result: mode, trace };
    }, 'temporal'],
  ] as const;
  const PRIVATE_SCOPES = ['companion_self_reflection', 'companion_self_creation'] as const;
  const SETTINGS = [undefined, 'local', 'configured'] as const;

  const answer = async ({ questions }: { questions: DecisionRequest['questions'] }): Promise<DecisionOutcome> => (
    'time_scoped' in questions ? nouls({ time_scoped: 0.9 }) : nouls({ m0: 0.1, m1: 0.5, m2: 0.95 })
  );

  function runtime(input: {
    mode: DecisionBackendMode;
    setting?: DecisionBackendSettings['privateMemorySearch'];
    remote?: RemoteDecisionBackend['decide'];
    maxRequestChars?: number;
  }) {
    const defaults = createDefaultDecisionBackendSettings();
    const local = vi.fn(async (request: DecisionRequest) => ({ ...await answer(request), backend: 'local' as const }));
    const remote = vi.fn(input.remote ?? answer);
    const settings: DecisionBackendSettings = {
      ...defaults,
      mode: input.mode,
      sites: SITES,
      jev: { ...defaults.jev, maxRequestChars: input.maxRequestChars ?? defaults.jev.maxRequestChars },
      ...(input.setting ? { privateMemorySearch: input.setting } : {}),
    };
    return {
      local,
      remote,
      decisions: createDecisionRuntime({ local: { decide: local }, jev: { decide: remote }, resolveSettings: () => settings }),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(STEPS)('%s', (_site, step, answered) => {
    it.each<[string, RemoteDecisionBackend['decide'], number | undefined, DecisionSiteTrace]>([
      ['failed', async () => ({ ok: false, reason: 'error', backend: 'jev', latencyMs: 3 }), undefined,
        { outcome: 'error', backend: 'jev', failureReason: 'error' }],
      ['refused', async () => { throw new Error('Remote decision refused: jev_daily_budget_exceeded'); }, undefined,
        { outcome: 'error', backend: 'jev', failureReason: 'error' }],
      ['late', (_request, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      }), undefined, { outcome: 'timeout' }],
      ['oversized', answer, 100, { outcome: 'error', backend: 'jev', failureReason: 'invalid_output' }],
    ])('keeps the own order of the search after a %s remote answer and asks no language model', async (
      _case, remote, maxRequestChars, trace,
    ) => {
      vi.useFakeTimers();
      const { decisions, local } = runtime({ mode: 'jev', remote, ...(maxRequestChars ? { maxRequestChars } : {}) });
      const search = step({ ...CONTEXT, decisions });
      await vi.runAllTimersAsync();
      await expect(search).resolves.toEqual({ result: undefined, trace: { ...trace, latencyMs: expect.any(Number) } });
      expect(local).not.toHaveBeenCalled();
    });

    it.each(PRIVATE_SCOPES)('lets Jev answer %s when the owner releases private searches', async (accessScope) => {
      const { decisions, local, remote } = runtime({ mode: 'jev', setting: 'configured' });
      await expect(step({ ...CONTEXT, accessScope, decisions })).resolves
        .toMatchObject({ result: answered, trace: { outcome: 'applied', backend: 'jev', changed: true } });
      expect(remote).toHaveBeenCalledTimes(1);
      expect(remote.mock.calls[0]![0].usage.correlation?.telemetryVisibility).toBe('companion_private');
      expect(local).not.toHaveBeenCalled();
    });

    it.each([undefined, 'local'] as const)('asks nobody in a private search while the setting is %s', async (setting) => {
      const { decisions, local, remote } = runtime({ mode: 'jev', ...(setting ? { setting } : {}) });
      for (const accessScope of PRIVATE_SCOPES) {
        await expect(step({ ...CONTEXT, accessScope, decisions }))
          .resolves.toEqual({ result: undefined, trace: { outcome: 'skipped' } });
      }
      expect(local).not.toHaveBeenCalled();
      expect(remote).not.toHaveBeenCalled();
    });

    it.each(SETTINGS)('lets the local model answer in the modes local and shadow, with the setting %s', async (setting) => {
      for (const mode of ['local', 'shadow'] as const) {
        const { decisions, local, remote } = runtime({ mode, ...(setting ? { setting } : {}) });
        const applied = { result: answered, trace: { outcome: 'applied', backend: 'local' } };
        for (const accessScope of PRIVATE_SCOPES) {
          await expect(step({ ...CONTEXT, accessScope, decisions })).resolves.toMatchObject(applied);
        }
        expect(remote).not.toHaveBeenCalled();
        await expect(step({ ...CONTEXT, decisions })).resolves.toMatchObject(applied);
        expect(remote).toHaveBeenCalledTimes(mode === 'shadow' ? 1 : 0);
        expect(local).toHaveBeenCalledTimes(3);
      }
    });

    it('shortens what the search asks about, never the memories', async () => {
      const { decisions, remote } = runtime({ mode: 'jev', setting: 'configured' });
      const contextText = `Look back at the week.\n${'user: and then we talked on.\n'.repeat(6_000)}user: good night`;
      await expect(step({ ...CONTEXT, contextText, accessScope: 'companion_self_reflection', decisions }))
        .resolves.toMatchObject({ result: answered, trace: { outcome: 'applied', backend: 'jev' } });
      const { state } = remote.mock.calls[0]![0];
      expect(state.turn).toMatch(/^Look back at the week\.[^]*user: good night$/u);
      expect(String(state.turn).length).toBeLessThan(96_000);
      if ('memories' in state) expect(state.memories).toMatchObject({ m0: { text: 'memory a' }, m2: { text: 'memory c' } });
    });
  });
});
