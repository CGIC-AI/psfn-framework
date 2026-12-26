import { describe, expect, it, vi } from 'vitest';
import { createCompanionJevDecisionBackend } from '../../app/companion/jev-decisions.js';
import { createDecisionRuntime } from '../../primitives/llm/decision/decide.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { extractionPreGateSkips } from '../../faculties/memory/extraction/decision-pregate.js';
import { resolveQueryIntentRetrievalMode } from '../../faculties/memory/retrieval/decision-routing.js';
import { logger } from '../../shared/logger.js';
import {
  createDefaultDecisionBackendSettings,
  type DecisionBackendSettings,
} from '../../system/config/decision-backend-config.js';
import type { DecisionsFetch } from '../../primitives/llm/decision/jev-transport.js';
import {
  TUTORIAL_REQUEST_BODY,
  TUTORIAL_RESPONSE_BODY,
} from '../../primitives/llm/decision/jev-transport.test-fixtures.js';
import type { DecisionQuestionSet } from '../../primitives/llm/decision/types.js';
import type {
  ModelUsageBudgetQueryPort,
  ModelUsageBudgetSpendSnapshot,
  ModelUsageEventInput,
} from '../../shared/telemetry/model-usage.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  createGatewayJevDecisionService,
  JevDecisionRefusedError,
  type GatewayJevDecisionServiceOptions,
} from './jev-decision-service.js';

const QUESTIONS = TUTORIAL_REQUEST_BODY.questions as unknown as DecisionQuestionSet;

function settings(mode: DecisionBackendSettings['mode'], sites: DecisionBackendSettings['sites'] = {}) {
  return { ...createDefaultDecisionBackendSettings(), mode, sites };
}

function makeConfig(overrides: Partial<SubstrateConfig> = {}): GatewayJevDecisionServiceOptions['config'] {
  return {
    decisionBackend: settings('jev'),
    openRouterApiBaseUrl: 'https://openrouter.ai/api/v1',
    openRouterApiKeyRef: { source: 'env', envName: 'OPENROUTER_API_KEY' } as SubstrateConfig['openRouterApiKeyRef'],
    credentialVault: { resolveOptional: () => 'sk-or-test-key' } as unknown as SubstrateConfig['credentialVault'],
    ...overrides,
  };
}

function okFetch(status = 200, body: unknown = TUTORIAL_RESPONSE_BODY) {
  return vi.fn<DecisionsFetch>(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }));
}

function service(config = makeConfig(), fetch = okFetch(), requireCompanionAttribution = false) {
  const usage: ModelUsageEventInput[] = [];
  let clock = 1_000;
  const svc = createGatewayJevDecisionService({
    config,
    requireCompanionAttribution,
    fetch,
    usageRecorder: { recordUsageEvent: async (event) => { usage.push(event); } },
    now: () => (clock += 10),
  });
  return { svc, fetch, usage };
}

const INPUT = {
  siteId: 'room.ambiguity' as const,
  state: TUTORIAL_REQUEST_BODY.state,
  questions: QUESTIONS,
  companionId: 'companion-test',
};

/** A search of the companion for herself, with everything a caller could wrongly send along. */
const PRIVATE_SEARCH = {
  ...INPUT,
  siteId: 'memory.rerank' as const,
  telemetryVisibility: 'companion_private' as const,
  usageAttribution: {
    sessionId: 'session-sentinel',
    turnId: 'turn-sentinel',
    requestId: 'request-sentinel',
    channelId: 'internal:reflection:sentinel',
    channelType: 'discord' as const,
    callType: 'memory' as const,
    chargeLane: 'interactive' as const,
    runtimeLaneClass: 'background_continuation' as const,
  },
};

describe('createGatewayJevDecisionService', () => {
  it.each([
    ['the block is absent', makeConfig({ decisionBackend: undefined }), INPUT, 'decision_backend_not_configured'],
    ['the site resolves to local', makeConfig({ decisionBackend: settings('local') }), INPUT, 'site_mode_local'],
    ['a per-site override is local', makeConfig({
      decisionBackend: settings('jev', { 'room.ambiguity': { mode: 'local' } }),
    }), INPUT, 'site_mode_local'],
    ['the site is companion-private', makeConfig(), { ...INPUT, siteId: 'intention.post_turn_pregate' as const },
      'companion_private_site'],
    ['the call is companion-private', makeConfig(), { ...INPUT, telemetryVisibility: 'companion_private' as const },
      'companion_private_call'],
    ['no OpenRouter key resolves', makeConfig({
      credentialVault: { resolveOptional: () => undefined } as unknown as SubstrateConfig['credentialVault'],
    }), INPUT, 'openrouter_credentials_unavailable'],
    ['no OpenRouter base URL is configured', makeConfig({ openRouterApiBaseUrl: undefined }), INPUT,
      'openrouter_credentials_unavailable'],
  ])('refuses before any network call when %s', async (_label, config, input, reasonCode) => {
    const { svc, fetch } = service(config);
    await expect(svc.decide(input)).rejects.toMatchObject({ reasonCode });
    await expect(svc.decide(input)).rejects.toBeInstanceOf(JevDecisionRefusedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an unattributed call on a fleet gateway before any network call (45z3w)', async () => {
    const { companionId: _unused, ...unattributed } = INPUT;
    const { svc, fetch, usage } = service(makeConfig(), okFetch(), true);
    await expect(svc.decide({ ...unattributed, siteId: 'intake.l2' }))
      .rejects.toMatchObject({ reasonCode: 'missing_companion_attribution' });
    expect(fetch).not.toHaveBeenCalled();
    expect(usage).toEqual([]);
  });

  it('ledgers a fleet intake.l2 call to its owning companion (45z3w)', async () => {
    const { svc, usage } = service(makeConfig(), okFetch(), true);
    await svc.decide({ ...INPUT, siteId: 'intake.l2', companionId: 'companion-b' });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      costSource: 'provider',
      attribution: { companionId: 'companion-b', purpose: 'decision', originStage: 'decision:intake.l2' },
    });
  });

  it('calls the Decisions endpoint on the OpenRouter origin and records provider cost', async () => {
    const { svc, fetch, usage } = service();
    const outcome = await svc.decide(INPUT);

    expect(outcome).toMatchObject({ ok: true, backend: 'jev', model: 'typesafe/jev-1.13-20260917' });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      status: 'success',
      callKind: 'completion',
      provider: 'openrouter',
      model: 'typesafe/jev-1.13-20260917',
      requestedModel: 'typesafe/jev-1.13',
      inputTokens: 476,
      outputTokens: 70,
      providerCostUsd: 0.000019992,
      costSource: 'provider',
      attribution: { companionId: 'companion-test', purpose: 'decision', originStage: 'decision:room.ambiguity' },
      metadata: { siteId: 'room.ambiguity', questionCount: 3 },
    });
    expect(JSON.stringify(usage[0])).not.toContain('checkout page');
  });

  it('answers while the usage row is still being written', async () => {
    const recordUsageEvent = vi.fn(() => new Promise<void>(() => undefined));
    const svc = createGatewayJevDecisionService({
      config: makeConfig(),
      requireCompanionAttribution: false,
      fetch: okFetch(),
      usageRecorder: { recordUsageEvent },
    });

    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: true });

    expect(recordUsageEvent).toHaveBeenCalledOnce();
  });

  it('records a failed call without the provider error body', async () => {
    const { svc, usage } = service(makeConfig(), okFetch(502, { error: { message: 'echo: checkout page' } }));
    const outcome = await svc.decide(INPUT);
    expect(outcome).toMatchObject({ ok: false, reason: 'error' });
    expect(usage[0]).toMatchObject({
      status: 'failure', errorCode: 'http_502', costSource: 'none', estimatedCostUsd: 0,
    });
    expect(JSON.stringify(usage[0])).not.toContain('checkout page');
  });

  it('pauses remote calls after a rate limit', async () => {
    const { svc, fetch } = service(makeConfig(), okFetch(429, { error: { code: 429 } }));
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: false });
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: false, reason: 'error', latencyMs: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('aborts the request at the configured timeout', async () => {
    const hanging = vi.fn<DecisionsFetch>((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const config = makeConfig({
      decisionBackend: { ...settings('jev'), jev: { ...settings('jev').jev, timeoutMs: 50 } },
    });
    const { svc, usage } = service(config, hanging);
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: false, reason: 'aborted' });
    // An aborted call may have been billed: its cost stays unknown (21c4v).
    expect(usage[0]).not.toHaveProperty('estimatedCostUsd');
  });
});

describe('Jev decision pricing (worst case before dispatch)', () => {
  const PRICING = { inputPer1MUsd: 0.5, outputPer1MUsd: 2, maxOutputTokens: 400 };
  const pricedConfig = (budgetEnabled = true) => makeConfig({
    decisionBackend: { ...settings('jev'), jev: { ...settings('jev').jev, timeoutMs: 50, pricing: PRICING } },
    modelRegistry: {
      schemaVersion: 1,
      models: [],
      budgetPolicy: { enabled: budgetEnabled, dailyUsdLimit: 1, monthlyUsdLimit: 1, currency: 'USD' },
    },
  });
  const hanging = () => vi.fn<DecisionsFetch>((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));

  it('charges an aborted call the request it sent, never its output bound or unknown cost (lomm1)', async () => {
    const { svc, usage } = service(pricedConfig(), hanging());
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: false, reason: 'aborted' });
    expect(usage).toHaveLength(1);
    const row = usage[0]!;
    expect(row).toMatchObject({ status: 'failure', costSource: 'estimate' });
    // Request bytes as input tokens at $0.5/M; the 400-token output bound
    // ($0.0008 at $2/M) is never booked: nothing was received.
    expect(row.estimatedCostUsd).toBeGreaterThan(0);
    expect(row.estimatedCostUsd).toBeLessThan((400 / 1_000_000) * 2);
  });

  it('charges a 2xx reply it could not read its worst case: output was produced, its size unknown', async () => {
    const unreadable = vi.fn<DecisionsFetch>(async () => new Response('not json', { status: 200 }));
    const { svc, usage } = service(pricedConfig(), unreadable);
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: false, reason: 'invalid_output' });
    expect(usage[0]!.estimatedCostUsd).toBeGreaterThan((400 / 1_000_000) * 2);
  });

  it('charges a completed call its reported tokens and keeps the provider cost', async () => {
    const { svc, usage } = service(pricedConfig());
    await svc.decide(INPUT);
    expect(usage[0]).toMatchObject({
      status: 'success',
      costSource: 'provider',
      providerCostUsd: 0.000019992,
      estimatedCostUsd: expect.closeTo(((476 * 0.5) + (70 * 2)) / 1_000_000, 9),
    });
  });

  it('refuses an unpriced Jev call before dispatch while the budget is enforced', async () => {
    const config = pricedConfig();
    const unpriced = makeConfig({
      ...config,
      decisionBackend: { ...config.decisionBackend!, jev: { ...config.decisionBackend!.jev, pricing: null } },
    });
    const { svc, fetch } = service(unpriced);
    await expect(svc.decide(INPUT)).rejects.toMatchObject({ reasonCode: 'jev_pricing_unavailable' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Jev daily decision ceiling fail-closed paths (na1r9)', () => {
  const PRICING = { inputPer1MUsd: 0.5, outputPer1MUsd: 2, maxOutputTokens: 400 };
  const ceilingConfig = (pricing: typeof PRICING | null = PRICING) => makeConfig({
    decisionBackend: { ...settings('jev'), jev: { ...settings('jev').jev, pricing, dailyBudgetUsd: 1 } },
  });
  const spend = (overrides: Partial<ModelUsageBudgetSpendSnapshot> = {}): ModelUsageBudgetSpendSnapshot => ({
    dayKey: '2026-11-28',
    monthKey: '2026-11',
    dailyEstimatedCostUsd: 0,
    monthlyEstimatedCostUsd: 0,
    dailyUnknownCostAttempts: 0,
    monthlyUnknownCostAttempts: 0,
    ...overrides,
  });

  it.each([
    ['no usage query is wired', ceilingConfig(), undefined, 'jev_budget_accounting_unavailable'],
    ['the usage query fails', ceilingConfig(), {
      getModelBudgetSpend: async () => { throw new Error('pool exhausted'); },
    }, 'jev_budget_accounting_unavailable'],
    ['a Jev row today has unknown cost', ceilingConfig(), {
      getModelBudgetSpend: async () => spend({ dailyUnknownCostAttempts: 1 }),
    }, 'jev_budget_unknown_cost'],
    ['the ceiling has no pricing to bound a call', ceilingConfig(null), {
      getModelBudgetSpend: async () => spend(),
    }, 'jev_pricing_unavailable'],
  ] satisfies [string, GatewayJevDecisionServiceOptions['config'], ModelUsageBudgetQueryPort | undefined, string][])(
    'refuses before any network call when %s',
    async (_label, config, budgetQuery, reasonCode) => {
      const fetch = okFetch();
      const svc = createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: false,
        fetch,
        ...(budgetQuery ? { budgetQuery } : {}),
      });
      await expect(svc.decide(INPUT)).rejects.toMatchObject({ reasonCode });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('scopes the spend read to the companion, the Jev attribution and the day of its ceiling', async () => {
    const getModelBudgetSpend = vi.fn<ModelUsageBudgetQueryPort['getModelBudgetSpend']>(async () => spend());
    const svc = createGatewayJevDecisionService({
      config: ceilingConfig(),
      requireCompanionAttribution: false,
      fetch: okFetch(),
      budgetQuery: { getModelBudgetSpend },
    });
    await expect(svc.decide(INPUT)).resolves.toMatchObject({ ok: true });
    const [[nowMs = NaN, scope] = []] = getModelBudgetSpend.mock.calls;
    expect(scope).toEqual({
      companionId: 'companion-test',
      attribution: { service: 'decision', process: 'jev' },
      accountingStartMs: Date.parse(new Date(nowMs).toISOString().slice(0, 10)),
    });
  });

  it('reports a ceiling that a private search reached without telling of the search', async () => {
    const written = vi.spyOn(logger, 'write');
    const emit = vi.fn(async () => undefined);
    const svc = createGatewayJevDecisionService({
      config: makeConfig({ decisionBackend: { ...ceilingConfig().decisionBackend!, privateMemorySearch: 'configured' } }),
      requireCompanionAttribution: true,
      fetch: okFetch(),
      budgetQuery: { getModelBudgetSpend: async () => spend({ dailyEstimatedCostUsd: 1 }) },
      healthEvents: { emit },
    });
    await expect(svc.decide(PRIVATE_SEARCH)).rejects.toMatchObject({ reasonCode: 'jev_daily_budget_exceeded' });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
    const records = JSON.stringify([emit.mock.calls, written.mock.calls]);
    written.mockRestore();
    expect(records).toContain('decision_budget_exceeded');
    expect(records).not.toMatch(/sentinel|memory\.|companion_private/u);
  });
});


describe('private memory searches', () => {
  const released = (mode: DecisionBackendSettings['mode'], sites: DecisionBackendSettings['sites'] = {}) => makeConfig({
    decisionBackend: { ...settings(mode, sites), privateMemorySearch: 'configured' },
  });

  it.each([
    ['its own settings say nothing about them', makeConfig(), PRIVATE_SEARCH],
    ['its own settings keep them local', makeConfig({
      decisionBackend: { ...settings('jev'), privateMemorySearch: 'local' },
    }), PRIVATE_SEARCH],
    ['the site is only compared', released('shadow'), PRIVATE_SEARCH],
    ['the site is only compared by its own mode', released('jev', { 'memory.rerank': { mode: 'shadow' } }), PRIVATE_SEARCH],
    ['the site is local', released('local'), PRIVATE_SEARCH],
    ['the call creates memories', released('jev'), { ...PRIVATE_SEARCH, siteId: 'memory.extraction_pregate' as const }],
    ['the call names the themes of an episode', released('jev'), { ...PRIVATE_SEARCH, siteId: 'memory.episodic_themes' as const }],
  ])('are refused before any network call when %s', async (_label, config, input) => {
    const { svc, fetch, usage } = service(config);
    await expect(svc.decide(input)).rejects.toMatchObject({ reasonCode: 'companion_private_call' });
    expect(fetch).not.toHaveBeenCalled();
    expect(usage).toEqual([]);
  });

  it.each([
    ['answered', okFetch(), { status: 'success', providerCostUsd: 0.000019992 }],
    ['failed', okFetch(502, { error: { message: 'echo: checkout page' } }), { status: 'failure', errorCode: 'http_502' }],
  ])('leave the operator nothing but the cost and its companion when %s', async (_label, fetch, row) => {
    const written = vi.spyOn(logger, 'write');
    const { svc, usage } = service(released('jev'), fetch);
    await svc.decide(PRIVATE_SEARCH);
    const records = JSON.stringify(written.mock.calls);
    written.mockRestore();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(usage).toEqual([expect.objectContaining({ ...row, telemetryVisibility: 'companion_private' })]);
    expect(usage[0]!.attribution).toEqual({
      companionId: 'companion-test',
      callType: 'background',
      purpose: 'companion_private.background',
      originType: 'background',
      originStage: 'companion_private.background',
      service: 'decision',
      process: 'jev',
      runtimeLaneClass: 'background_continuation',
    });
    expect(`${JSON.stringify(usage)}${records}`).not.toMatch(/sentinel|memory\.|checkout page/u);
  });
});

// The standalone host binds the same service to a real companion decision site.
describe('standalone companion decision routing', () => {
  it('answers an eligible extraction pre-gate remotely and keeps private and wrong-owner turns local', async () => {
    const owner = settings('local', { 'memory.extraction_pregate': { mode: 'jev', enabled: true, threshold: 0.8 } });
    const fetch = okFetch(200, {
      model: owner.jev.model,
      answers: { nothing_to_do: { type: 'noul', noul: 0.99 } },
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    const events: ModelUsageEventInput[] = [];
    const decisions = createDecisionRuntime({
      resolveSettings: () => owner,
      local: { decide: async () => ({ ok: false, backend: 'local', reason: 'error', latencyMs: 0 }) },
      jev: createCompanionJevDecisionBackend({
        config: { decisionBackend: owner },
        apiKey: 'standalone-test-key',
        apiBaseUrl: 'https://router.example/api/v1',
        companionId: 'companion-one',
        usageRecorder: { recordUsageEvent: async row => { events.push(row); } },
        fetch,
      }),
    });
    const gate = (channelId = 'test-channel') => extractionPreGateSkips({
      decisions,
      channelId,
      entries: [{ id: 1, role: 'user', content: 'hi', channelId, timestamp: 1 }],
    });

    expect(await runWithRequestContext({ companionId: 'companion-one', turnId: 'owned-turn' }, gate)).toBe(true);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://router.example/api/alpha/decisions');
    expect(fetch.mock.calls[0]?.[1].headers.Authorization).toBe('Bearer standalone-test-key');
    expect(fetch.mock.calls[0]?.[1].body).not.toContain('owned-turn');
    expect(events[0]?.attribution).toMatchObject({
      companionId: 'companion-one',
      turnId: 'owned-turn',
      originStage: 'decision:memory.extraction_pregate',
    });
    expect(await runWithRequestContext({ telemetryVisibility: 'companion_private' }, gate)).toBe(false);
    expect(await gate('internal:free-time:private')).toBe(false);
    expect(await runWithRequestContext({ companionId: 'other-companion' }, gate)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('answers a private memory search remotely only with the owner setting', async () => {
    const owner: DecisionBackendSettings = {
      ...settings('jev', { 'memory.query_intent': { enabled: true, threshold: 0.7, latencyBudgetMs: 1_000 } }),
      privateMemorySearch: 'configured',
    };
    const fetch = okFetch(200, {
      model: owner.jev.model,
      answers: { time_scoped: { type: 'noul', noul: 0.9 } },
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    const events: ModelUsageEventInput[] = [];
    const search = (decisionBackend: DecisionBackendSettings) => runWithRequestContext({
      companionId: 'companion-one', channelId: 'internal:reflection:sentinel', turnId: 'turn-sentinel',
    }, async () => await resolveQueryIntentRetrievalMode({
      decisions: createDecisionRuntime({
        // The runtime allows it either way: the host has to look at its own settings.
        resolveSettings: () => owner,
        local: { decide: async () => { throw new Error('the local backend must not answer'); } },
        jev: createCompanionJevDecisionBackend({
          config: { decisionBackend },
          apiKey: 'standalone-test-key',
          apiBaseUrl: 'https://router.example/api/v1',
          companionId: 'companion-one',
          usageRecorder: { recordUsageEvent: async row => { events.push(row); } },
          fetch,
        }),
      }),
      contextText: 'What happened last week?',
      channelId: 'internal:reflection:sentinel',
      companionId: 'companion-one',
      accessScope: 'companion_self_reflection',
      current: undefined,
    }));

    const { privateMemorySearch: _released, ...kept } = owner;
    await expect(search(kept)).resolves.toMatchObject({ mode: undefined, trace: { outcome: 'error', backend: 'jev' } });
    expect(fetch).not.toHaveBeenCalled();

    await expect(search(owner)).resolves.toMatchObject({ mode: 'temporal', trace: { outcome: 'applied', backend: 'jev' } });
    expect(events).toEqual([expect.objectContaining({ telemetryVisibility: 'companion_private' })]);
    expect(events[0]!.attribution).toMatchObject({ companionId: 'companion-one', service: 'decision', process: 'jev' });
    expect(JSON.stringify(events)).not.toMatch(/sentinel|last week|query_intent/u);
  });
});
