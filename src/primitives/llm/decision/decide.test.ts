import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultDecisionBackendSettings,
  DECISION_SITE_IDS,
  type DecisionBackendSettings,
  type DecisionSiteId,
} from '../../../system/config/decision-backend-config.js';
import { logger } from '../../../shared/logger.js';
import { runWithRequestContext } from '../request-context.js';
import { countTokens } from '../tokens.js';
import { buildLLMWorkSpec } from '../work-spec.js';
import { createDecisionRuntime, type RemoteDecisionBackend } from './decide.js';
import type { LocalDecisionBackend } from './local-backend.js';
import type { DecisionShadowRecord } from './shadow-record.js';
import type { DecisionOutcome, DecisionRequest } from './types.js';

const LOCAL_OUTCOME: DecisionOutcome = {
  ok: true,
  answers: { relevant: { type: 'noul', pYes: 0.8 } },
  backend: 'local',
  probabilitySource: 'self_report_uncalibrated',
  latencyMs: 3,
};

const JEV_OUTCOME: DecisionOutcome = {
  ok: true,
  answers: { relevant: { type: 'noul', pYes: 0.2 } },
  backend: 'jev',
  probabilitySource: 'jev',
  latencyMs: 40,
  model: 'typesafe/jev-1.13-20260917',
  costUsd: 0.00002,
};

function makeRequest(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
  return {
    siteId: 'room.ambiguity',
    state: { message: 'anyone around?' },
    questions: { relevant: { type: 'noul', instructions: 'Is this relevant?' } },
    workSpec: buildLLMWorkSpec({ purpose: 'decision', durable: false }),
    ...overrides,
  };
}

function settingsWith(
  mode: DecisionBackendSettings['mode'],
  sites: DecisionBackendSettings['sites'] = {},
  jev: Partial<DecisionBackendSettings['jev']> = {},
): DecisionBackendSettings {
  const defaults = createDefaultDecisionBackendSettings();
  return { ...defaults, mode, sites, jev: { ...defaults.jev, ...jev } };
}

function rig(settings: DecisionBackendSettings | undefined, jevImpl?: RemoteDecisionBackend['decide']) {
  const local: LocalDecisionBackend = { decide: vi.fn(async () => LOCAL_OUTCOME) };
  const jev = { decide: vi.fn(jevImpl ?? (async () => JEV_OUTCOME)) };
  const records: DecisionShadowRecord[] = [];
  const runtime = createDecisionRuntime({
    local,
    jev,
    resolveSettings: () => settings,
    shadowSink: { record: (entry) => records.push(entry) },
    now: () => 1_000,
  });
  return { runtime, local, jev, records };
}

describe('createDecisionRuntime', () => {
  it('stays local and never calls the remote backend when the block is absent', async () => {
    const { runtime, jev } = rig(undefined);
    await expect(runtime.decide(makeRequest())).resolves.toEqual(LOCAL_OUTCOME);
    expect(jev.decide).not.toHaveBeenCalled();
  });

  it('stays local with the default settings', async () => {
    const { runtime, jev } = rig(createDefaultDecisionBackendSettings());
    await expect(runtime.decide(makeRequest())).resolves.toEqual(LOCAL_OUTCOME);
    expect(jev.decide).not.toHaveBeenCalled();
  });

  it('uses the site local strategy instead of the generic backend', async () => {
    const { runtime, local } = rig(undefined);
    const siteOutcome: DecisionOutcome = { ...LOCAL_OUTCOME, latencyMs: 9 };
    await expect(runtime.decide(makeRequest(), { localStrategy: async () => siteOutcome }))
      .resolves.toBe(siteOutcome);
    expect(local.decide).not.toHaveBeenCalled();
  });

  it('answers from jev in jev mode with the decision content and only the lane and correlation as usage', async () => {
    const { runtime, jev, local } = rig(settingsWith('jev'));
    const correlation = { callType: 'background' as const, originStage: 'room.ambiguity', channelId: 'room-1' };
    const workSpec = buildLLMWorkSpec({ purpose: 'decision', durable: false, maxOutputTokens: 64, correlation });
    await expect(runtime.decide(makeRequest({ workSpec }))).resolves.toEqual(JEV_OUTCOME);
    expect(local.decide).not.toHaveBeenCalled();
    expect(jev.decide.mock.calls[0]?.[0]).toEqual({
      siteId: 'room.ambiguity',
      state: { message: 'anyone around?' },
      questions: { relevant: { type: 'noul', instructions: 'Is this relevant?' } },
      usage: { lane: workSpec.lane, correlation },
    });
  });

  it('measures only the decision content against the request bound', async () => {
    const message = 'x'.repeat(800);
    const contentChars = JSON.stringify({
      siteId: 'room.ambiguity',
      state: { message },
      questions: { relevant: { type: 'noul', instructions: 'Is this relevant?' } },
    }).length;
    const { runtime, jev } = rig(settingsWith('jev', {}, { maxRequestChars: contentChars }));
    const workSpec = buildLLMWorkSpec({
      purpose: 'decision',
      durable: false,
      correlation: { channelId: `channel-${'y'.repeat(400)}`, turnId: 'turn-1' },
    });
    await expect(runtime.decide(makeRequest({ state: { message }, workSpec }))).resolves.toEqual(JEV_OUTCOME);
    expect(jev.decide).toHaveBeenCalledTimes(1);
  });

  it('lets a per-site override win over the global mode, both ways', async () => {
    const localSite = rig(settingsWith('jev', { 'room.ambiguity': { mode: 'local' } }));
    await localSite.runtime.decide(makeRequest());
    expect(localSite.jev.decide).not.toHaveBeenCalled();

    const jevSite = rig(settingsWith('local', { 'room.ambiguity': { mode: 'jev' } }));
    await expect(jevSite.runtime.decide(makeRequest())).resolves.toEqual(JEV_OUTCOME);
    expect(jevSite.runtime.effectiveMode('memory.rerank')).toBe('local');
  });

  it.each<[DecisionSiteId, DecisionBackendSettings['mode']]>([
    ['intention.post_turn_pregate', 'jev'],
    ['intention.post_turn_pregate', 'shadow'],
  ])('keeps companion-private site %s local under %s', async (siteId, mode) => {
    const { runtime, jev, records } = rig(settingsWith(mode, { [siteId]: { mode } }));
    await expect(runtime.decide(makeRequest({ siteId }))).resolves.toEqual(LOCAL_OUTCOME);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(jev.decide).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    expect(runtime.effectiveMode(siteId)).toBe('local');
  });

  it('keeps a companion-private correlation local on a shareable site', async () => {
    const { runtime, jev } = rig(settingsWith('jev'));
    await runtime.decide(makeRequest({
      workSpec: buildLLMWorkSpec({
        purpose: 'decision',
        durable: false,
        correlation: { telemetryVisibility: 'companion_private' },
      }),
    }));
    expect(jev.decide).not.toHaveBeenCalled();
  });

  it('falls back to local on a remote failure and logs the reason without state', async () => {
    const written = vi.spyOn(logger, 'write');
    const { runtime } = rig(settingsWith('jev'), async () => ({
      ok: false, reason: 'invalid_output', backend: 'jev', latencyMs: 12,
    }));
    await expect(runtime.decide(makeRequest())).resolves.toEqual({ ...LOCAL_OUTCOME, backend: 'local-fallback' });
    const warning = written.mock.calls.map(([info]) => info as Record<string, unknown>)
      .find(info => info.message === 'Remote decision backend returned no answer; answering locally');
    written.mockRestore();
    expect(warning).toMatchObject({ level: 'warn', siteId: 'room.ambiguity', reason: 'invalid_output', latencyMs: 12 });
    expect(JSON.stringify(warning)).not.toContain('anyone around');
  });

  it('falls back to local when the remote backend throws', async () => {
    const { runtime } = rig(settingsWith('jev'), async () => {
      throw new Error('network down');
    });
    await expect(runtime.decide(makeRequest())).resolves.toMatchObject({ ok: true, backend: 'local-fallback' });
  });

  it('aborts the remote call at the configured timeout and falls back', async () => {
    let seenSignal: AbortSignal | undefined;
    const { runtime } = rig(settingsWith('jev', {}, { timeoutMs: 50 }), (_request, signal) => {
      seenSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    await expect(runtime.decide(makeRequest())).resolves.toMatchObject({ backend: 'local-fallback' });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('takes a remote answer that came within the time limit while the process was busy', async () => {
    const { runtime, local } = rig(settingsWith('jev', {}, { timeoutMs: 5 }), (_request, signal) => (
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
        setImmediate(() => resolve(JEV_OUTCOME));
      })
    ));
    // Started among the immediates, so that the expired limit comes first and the waiting answer after it.
    await new Promise(resolve => setImmediate(resolve));
    const answer = runtime.decide(makeRequest());
    const startedAt = performance.now();
    while (performance.now() - startedAt < 10) { /* busy for longer than the limit */ }
    await expect(answer).resolves.toEqual(JEV_OUTCOME);
    expect(local.decide).not.toHaveBeenCalled();
  });

  it('does not send a state larger than the request bound', async () => {
    const { runtime, jev } = rig(settingsWith('jev', {}, { maxRequestChars: 1_000 }));
    const outcome = await runtime.decide(makeRequest({ state: { message: 'x'.repeat(2_000) } }));
    expect(jev.decide).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ backend: 'local-fallback' });
  });

  describe('for a caller that goes on without an answer', () => {
    const ALONE = { localFallback: false } as const;
    const LONG_STATE = { message: 'x'.repeat(2_000) };
    const privately = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => makeRequest({
      workSpec: buildLLMWorkSpec({
        purpose: 'decision', durable: false, correlation: { telemetryVisibility: 'companion_private' },
      }),
      ...overrides,
    });
    const untilAborted: RemoteDecisionBackend['decide'] = (_request, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each<[string, string, DecisionRequest['state'], RemoteDecisionBackend['decide']]>([
      ['failed', 'error', {}, async () => ({ ok: false, reason: 'error', backend: 'jev', latencyMs: 7 })],
      ['refused', 'error', {}, async () => { throw new Error('Remote decision refused: site_mode_local'); }],
      ['late', 'aborted', {}, untilAborted],
      ['oversized', 'invalid_output', LONG_STATE, async () => JEV_OUTCOME],
    ])('ends with a %s remote answer, which any other caller still gets answered locally', async (_case, reason, state, answer) => {
      vi.useFakeTimers();
      const { runtime, local } = rig(settingsWith('jev', {}, { maxRequestChars: 1_000 }), answer);
      const alone = runtime.decide(makeRequest({ state }), ALONE);
      await vi.runAllTimersAsync();
      await expect(alone).resolves.toMatchObject({ ok: false, reason, backend: 'jev' });
      expect(local.decide).not.toHaveBeenCalled();

      const other = runtime.decide(makeRequest({ state }));
      await vi.runAllTimersAsync();
      await expect(other).resolves.toEqual({ ...LOCAL_OUTCOME, backend: 'local-fallback' });
      expect(local.decide).toHaveBeenCalledTimes(1);
    });

    it('does not start the strategy of the site either', async () => {
      const { runtime } = rig(settingsWith('jev'), async () => { throw new Error('network down'); });
      const localStrategy = vi.fn(async () => LOCAL_OUTCOME);
      await expect(runtime.decide(makeRequest(), { ...ALONE, localStrategy })).resolves.toMatchObject({ ok: false });
      expect(localStrategy).not.toHaveBeenCalled();
    });

    it('asks nobody when the chosen remote backend may not see the call', async () => {
      const { runtime, local, jev } = rig(settingsWith('jev'));
      await expect(runtime.decide(privately(), ALONE)).resolves.toMatchObject({ ok: false, backend: 'jev' });
      await expect(runtime.decide(makeRequest({ siteId: 'intention.post_turn_pregate' }), ALONE))
        .resolves.toMatchObject({ ok: false, backend: 'jev' });
      expect(local.decide).not.toHaveBeenCalled();
      expect(jev.decide).not.toHaveBeenCalled();
    });

    it.each(['local', 'shadow'] as const)('is answered locally in %s mode, private or not', async (mode) => {
      const { runtime, local } = rig(settingsWith(mode));
      await expect(runtime.decide(makeRequest(), ALONE)).resolves.toEqual(LOCAL_OUTCOME);
      await expect(runtime.decide(privately(), ALONE)).resolves.toEqual(LOCAL_OUTCOME);
      expect(local.decide).toHaveBeenCalledTimes(2);
    });

    it('does not announce a local answer, and does not name the site of a private call', async () => {
      const written = vi.spyOn(logger, 'write');
      const settings: DecisionBackendSettings = { ...settingsWith('jev'), privateMemorySearch: 'configured' };
      const { runtime } = rig(settings, async () => { throw new Error('network down'); });
      await runtime.decide(makeRequest({ siteId: 'memory.rerank' }), ALONE);
      await runtime.decide(privately({ siteId: 'memory.rerank' }), ALONE);
      const records = written.mock.calls.map(([info]) => info as Record<string, unknown>);
      written.mockRestore();
      expect(records).toEqual([
        expect.objectContaining({ level: 'warn', message: 'Remote decision backend failed; going on without an answer', siteId: 'memory.rerank' }),
        expect.objectContaining({ level: 'warn', message: 'Remote decision backend failed; going on without an answer' }),
      ]);
      expect(JSON.stringify(records[1])).not.toContain('memory.rerank');
    });
  });

  describe('private calls and the setting for the memory search', () => {
    const PRIVATE = { telemetryVisibility: 'companion_private' } as const;
    const PRIVATE_SPEC = buildLLMWorkSpec({ purpose: 'decision', durable: false, correlation: PRIVATE });
    const configured = (mode: DecisionBackendSettings['mode']): DecisionBackendSettings => (
      { ...settingsWith(mode), privateMemorySearch: 'configured' }
    );

    it.each(DECISION_SITE_IDS)('sends a private call of %s to jev only when it is a step of the memory search', async (siteId) => {
      const { runtime, jev } = rig(configured('jev'));
      const isSearch = siteId === 'memory.query_intent' || siteId === 'memory.rerank';
      await runtime.decide(makeRequest({ siteId, workSpec: PRIVATE_SPEC }));
      expect(jev.decide).toHaveBeenCalledTimes(isSearch ? 1 : 0);
    });

    it.each(DECISION_SITE_IDS)('takes a call of %s for private when the request around it is', async (siteId) => {
      const written = vi.spyOn(logger, 'write');
      const { runtime, jev } = rig(configured('jev'), async () => { throw new Error('network down'); });
      const isSearch = siteId === 'memory.query_intent' || siteId === 'memory.rerank';
      await runWithRequestContext(PRIVATE, async () => await runtime.decide(makeRequest({ siteId })));
      const lines = JSON.stringify(written.mock.calls);
      written.mockRestore();
      expect(jev.decide).toHaveBeenCalledTimes(isSearch ? 1 : 0);
      expect(lines).not.toContain(siteId);
    });

    it('tells a caller beforehand where a private call would go', () => {
      const privately = (settings: DecisionBackendSettings, siteId: DecisionSiteId) => (
        rig(settings).runtime.effectiveMode(siteId, 'companion_private')
      );
      expect(privately(configured('jev'), 'memory.rerank')).toBe('jev');
      expect(privately(configured('jev'), 'memory.episodic_themes')).toBe('local');
      expect(privately(configured('shadow'), 'memory.rerank')).toBe('local');
      expect(privately(settingsWith('jev'), 'memory.rerank')).toBe('local');
      expect(rig(settingsWith('jev')).runtime.effectiveMode('memory.rerank')).toBe('jev');
    });

    it.each(['local', 'shadow'] as const)('sends nothing private anywhere in %s mode', async (mode) => {
      const { runtime, jev, records } = rig(configured(mode));
      await expect(runtime.decide(makeRequest({ siteId: 'memory.rerank', workSpec: PRIVATE_SPEC })))
        .resolves.toEqual(LOCAL_OUTCOME);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(jev.decide).not.toHaveBeenCalled();
      expect(records).toEqual([]);
    });
  });

  describe('a request that is too long for the remote model', () => {
    const FITTING = { localFallback: false, shortenable: 'message' } as const;
    const LONG = `What is asked. ${'So "much" was said.\n'.repeat(400)} The newest line.`;
    const sent = (jev: ReturnType<typeof rig>['jev']) => {
      expect(jev.decide).toHaveBeenCalledTimes(1);
      const { usage: _usage, ...content } = jev.decide.mock.calls[0]![0];
      return content;
    };

    it('loses the middle of the text the caller named, and no more than it has to', async () => {
      const { runtime, jev } = rig(settingsWith('jev', {}, { maxRequestChars: 2_000 }));
      await expect(runtime.decide(makeRequest({ state: { message: LONG, room: 'kept' } }), FITTING))
        .resolves.toEqual(JEV_OUTCOME);
      const content = sent(jev);
      expect(content.state).toEqual({ message: expect.stringMatching(/^What is asked\. [^]*\[\.\.\.\][^]* The newest line\.$/u), room: 'kept' });
      expect(JSON.stringify(content).length).toBeLessThanOrEqual(2_000);
      expect(JSON.stringify(content).length).toBeGreaterThan(1_990);
    });

    it('stays within the tokens of the model in a script that needs many of them', async () => {
      const { runtime, jev } = rig(settingsWith('jev'));
      await runtime.decide(makeRequest({ state: { message: '今天天气很好,我们一起去公园散步。'.repeat(5_000) } }), FITTING);
      expect(countTokens(JSON.stringify(sent(jev)))).toBeLessThanOrEqual(32_000);
      expect(String(sent(jev).state.message).length).toBeGreaterThan(20_000);
    });

    it.each([
      ['a short text whole', 'What is asked?', /^What is asked\?$/u],
      ['a long one with enough left to ask with', LONG, /^What is asked\. [^]{2900,}\[\.\.\.\][^]{2900,} The newest line\.$/u],
    ])('is sent although the rest alone needs many tokens, %s', async (_case, message, kept) => {
      const memories = '今日はとても天気がいいので、みんなで公園に行きました。'.repeat(950);
      const { runtime, jev } = rig(settingsWith('jev'));
      await expect(runtime.decide(makeRequest({ state: { message, memories } }), FITTING)).resolves.toEqual(JEV_OUTCOME);
      expect(sent(jev).state).toEqual({ message: expect.stringMatching(kept), memories });
      expect(countTokens(JSON.stringify(sent(jev)))).toBeLessThanOrEqual(32_000);
    });

    it('is left alone when it fits', async () => {
      const { runtime, jev } = rig(settingsWith('jev'));
      await runtime.decide(makeRequest({ state: { message: LONG } }), FITTING);
      expect(sent(jev).state).toEqual({ message: LONG });
    });

    it('is not sent when the rest alone is too long', async () => {
      const { runtime, jev, local } = rig(settingsWith('jev', {}, { maxRequestChars: 1_000 }));
      await expect(runtime.decide(makeRequest({ state: { message: LONG, memories: 'y'.repeat(1_000) } }), FITTING))
        .resolves.toMatchObject({ ok: false, reason: 'invalid_output', backend: 'jev' });
      expect(jev.decide).not.toHaveBeenCalled();
      expect(local.decide).not.toHaveBeenCalled();
    });

    it('is compared as it is in shadow mode', async () => {
      const { runtime, jev, local, records } = rig(settingsWith('shadow', {}, { maxRequestChars: 1_000 }));
      const request = makeRequest({ state: { message: LONG } });
      await runtime.decide(request, FITTING);
      await vi.waitFor(() => expect(records).toHaveLength(1));
      expect(jev.decide).not.toHaveBeenCalled();
      expect(local.decide).toHaveBeenCalledWith(request);
    });
  });

  it('falls back to local when no remote backend is wired', async () => {
    const local: LocalDecisionBackend = { decide: vi.fn(async () => LOCAL_OUTCOME) };
    const runtime = createDecisionRuntime({ local, resolveSettings: () => settingsWith('jev') });
    await expect(runtime.decide(makeRequest())).resolves.toMatchObject({ backend: 'local-fallback' });
  });

  it('acts on local in shadow mode and writes a content-free comparison record', async () => {
    const { runtime, jev, records } = rig(settingsWith('shadow'));
    await expect(runtime.decide(makeRequest())).resolves.toEqual(LOCAL_OUTCOME);
    await vi.waitFor(() => expect(records).toHaveLength(1));
    expect(jev.decide).toHaveBeenCalledTimes(1);
    expect(records[0]).toEqual({
      schemaVersion: 1,
      recordType: 'decision_shadow_comparison',
      recordedAtMs: 1_000,
      siteId: 'room.ambiguity',
      questions: { relevant: 'noul' },
      local: {
        ok: true,
        answers: { relevant: { type: 'noul', pYes: 0.8 } },
        latencyMs: 3,
        probabilitySource: 'self_report_uncalibrated',
      },
      jev: {
        ok: true,
        answers: { relevant: { type: 'noul', pYes: 0.2 } },
        latencyMs: 40,
        probabilitySource: 'jev',
        model: 'typesafe/jev-1.13-20260917',
        costUsd: 0.00002,
      },
      agreement: { relevant: false },
    });
    expect(JSON.stringify(records[0])).not.toContain('anyone around');
  });

  it('does not delay the shadow caller on a slow remote backend', async () => {
    let release: ((outcome: DecisionOutcome) => void) | undefined;
    const { runtime, records } = rig(settingsWith('shadow'), () => new Promise((resolve) => {
      release = resolve;
    }));
    await expect(runtime.decide(makeRequest())).resolves.toEqual(LOCAL_OUTCOME);
    expect(records).toHaveLength(0);
    release?.(JEV_OUTCOME);
    await vi.waitFor(() => expect(records).toHaveLength(1));
  });

  it('records a failed remote side with null agreement in shadow mode', async () => {
    const { runtime, records } = rig(settingsWith('shadow'), async () => ({
      ok: false, reason: 'error', backend: 'jev', latencyMs: 7,
    }));
    await runtime.decide(makeRequest());
    await vi.waitFor(() => expect(records).toHaveLength(1));
    expect(records[0]?.agreement).toEqual({ relevant: null });
    expect(records[0]?.jev).toEqual({ ok: false, reason: 'error', latencyMs: 7 });
  });
});
