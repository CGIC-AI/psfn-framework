import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ModelUsageBudgetQueryPort } from '../../shared/telemetry/model-usage.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  findRegistryEntryByModelId,
  findRegistryEntryByProviderModel,
  ModelBudgetController,
  resolveModelUsageCostRates,
  resolveModelUsageCostRatesForIdentity,
} from './model-budget.js';

function makeConfig(dataDir: string, overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  const config: SubstrateConfig = {
    primaryModel: 'z-ai/glm-5',
    primaryProvider: 'openrouter',
    extractionModel: 'deepseek/deepseek-v3.2',
    extractionProvider: 'openrouter',
    primaryMaxTokens: 4096,
    extractionMaxTokens: 2048,
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: join(dataDir, 'test.db'),
    extractionInterval: 5,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    modelRoster: {
      chat: { model: 'z-ai/glm-5', provider: 'openrouter', maxTokens: 4096, contextWindow: 128_000 },
      background: { model: 'deepseek/deepseek-v3.2', provider: 'openrouter', maxTokens: 2048, contextWindow: 128_000 },
    },
    modelRegistry: {
      schemaVersion: 1,
      budgetPolicy: {
        enabled: true,
        dailyUsdLimit: 1,
        monthlyUsdLimit: 10,
        currency: 'USD',
      },
      models: [
        {
          id: 'chat',
          rank: 10,
          identity: {
            provider: 'openrouter',
            model: 'z-ai/glm-5',
            source: { type: 'openrouter' },
          },
          purposes: [
            { purpose: 'chat', primary: true },
            { purpose: 'summary', primary: true },
            { purpose: 'reasoning', primary: true },
            { purpose: 'longContext', primary: true },
            { purpose: 'vision', primary: true },
            { purpose: 'moa', primary: true },
          ],
          capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 4096 },
          cost: { inputPer1MUsd: 1, outputPer1MUsd: 1, currency: 'USD' },
        },
        {
          id: 'background',
          rank: 20,
          identity: {
            provider: 'openrouter',
            model: 'deepseek/deepseek-v3.2',
            source: { type: 'openrouter' },
          },
          purposes: [
            { purpose: 'background', primary: true },
            { purpose: 'extraction', primary: true },
            { purpose: 'import_processing', primary: true },
          ],
          capabilities: { maxOutputTokens: 2048, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 2048 },
          cost: { inputPer1MUsd: 0.5, outputPer1MUsd: 0.5, currency: 'USD' },
        },
      ],
    },
    ...overrides,
  };

  return config;
}

describe('ModelBudgetController', () => {
  const nowMs = Date.parse('2026-03-06T10:00:00.000Z');
  const zeroSpend = {
    dayKey: '2026-03-06',
    monthKey: '2026-03',
    dailyEstimatedCostUsd: 0,
    monthlyEstimatedCostUsd: 0,
    dailyUnknownCostAttempts: 0,
    monthlyUnknownCostAttempts: 0,
  };
  const makeQuery = (
    snapshot: typeof zeroSpend = zeroSpend,
  ): ModelUsageBudgetQueryPort & { getModelBudgetSpend: ReturnType<typeof vi.fn> } => ({
    getModelBudgetSpend: vi.fn(async () => snapshot),
  });
  const preflightInput = {
    candidate: { provider: 'openrouter', model: 'z-ai/glm-5', maxTokens: 1000, slotKey: 'chat' },
    purpose: 'chat' as const,
    service: 'chat',
    process: 'agent.turn.prompt',
    estimatedInputTokens: () => 1000,
    estimatedOutputTokens: 1000,
    nowMs,
  };

  it('blocks projected spend using the canonical PostgreSQL budget projection', async () => {
    const dataDir = '/tmp/psfn-model-budget-canonical';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        budgetPolicy: {
          enabled: true,
          dailyUsdLimit: 0.001,
          monthlyUsdLimit: 10,
          currency: 'USD',
        },
      },
    });
    const query = makeQuery({
      ...zeroSpend,
      dailyEstimatedCostUsd: 0.001,
      monthlyEstimatedCostUsd: 0.1,
    });
    const controller = new ModelBudgetController(config, query);
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(query.getModelBudgetSpend).toHaveBeenCalledWith(nowMs, undefined, []);
    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('daily_budget_exceeded');
    expect(preflight.blockedEvent?.budget.dailyLimitUsd).toBe(0.001);
    expect(preflight.blockedEvent?.budget.dailySpentUsd).toBeCloseTo(0.001, 8);
  });

  it('scopes shared gateway budget projections to the correlated companion', async () => {
    const query = makeQuery();
    const controller = new ModelBudgetController(
      makeConfig('/tmp/psfn-model-budget-companion-scope'),
      query,
    );

    await controller.evaluatePreflight({
      ...preflightInput,
      correlation: { companionId: 'companion-a' },
    });

    expect(query.getModelBudgetSpend).toHaveBeenCalledWith(
      nowMs,
      { companionId: 'companion-a' },
      [],
    );
  });

  it('passes the configured accounting cutover to the canonical projection', async () => {
    const dataDir = '/tmp/psfn-model-budget-accounting-cutover';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const accountingStartMs = nowMs - 1_000;
    const query = makeQuery();
    const controller = new ModelBudgetController(makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        budgetPolicy: {
          ...baseRegistry.budgetPolicy!,
          accountingStartMs,
        },
      },
    }), query);

    await controller.evaluatePreflight({
      ...preflightInput,
      correlation: { companionId: 'companion-a' },
    });

    expect(query.getModelBudgetSpend).toHaveBeenCalledWith(
      nowMs,
      { companionId: 'companion-a', accountingStartMs },
      [],
    );
  });

  it('fails closed without querying when the accounting cutover is in the future', async () => {
    const dataDir = '/tmp/psfn-model-budget-future-accounting-cutover';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const query = makeQuery();
    const controller = new ModelBudgetController(makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        budgetPolicy: {
          ...baseRegistry.budgetPolicy!,
          accountingStartMs: nowMs + 1,
        },
      },
    }), query);

    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(query.getModelBudgetSpend).not.toHaveBeenCalled();
    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('accounting_unavailable');
    expect(preflight.accountingError?.message).toContain('accountingStartMs');
  });

  it('fails closed when a canonical historical attempt has unknown estimated cost', async () => {
    const query = makeQuery({
      ...zeroSpend,
      dailyUnknownCostAttempts: 1,
      monthlyUnknownCostAttempts: 1,
    });
    const controller = new ModelBudgetController(makeConfig('/tmp/psfn-model-budget-unknown'), query);
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('unknown_historical_cost');
    expect(preflight.blockedEvent?.budget.dailyUnknownCostAttempts).toBe(1);
  });

  it('fails closed when canonical accounting is unavailable', async () => {
    const controller = new ModelBudgetController(makeConfig('/tmp/psfn-model-budget-unavailable'));
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('accounting_unavailable');
  });

  it('retains the canonical accounting failure as diagnostic cause', async () => {
    const databaseError = new Error('postgres connection refused');
    const controller = new ModelBudgetController(
      makeConfig('/tmp/psfn-model-budget-query-error'),
      { getModelBudgetSpend: vi.fn().mockRejectedValue(databaseError) },
    );
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('accounting_unavailable');
    expect(preflight.accountingError).toBe(databaseError);
  });

  it('fails closed when budget is enabled but candidate cost metadata is missing', async () => {
    const dataDir = '/tmp/psfn-model-budget-missing-rate';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        models: baseRegistry.models.map((entry) => {
          if (entry.id !== 'chat') return entry;
          const { cost: _unusedCost, ...withoutCost } = entry;
          return withoutCost;
        }),
      },
    });
    const controller = new ModelBudgetController(config, makeQuery());
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('missing_cost_metadata');
  });

  it('admits an explicitly zero-priced candidate as known $0 pricing', async () => {
    const dataDir = '/tmp/model-budget-zero-rate';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        models: baseRegistry.models.map(entry => (entry.id === 'chat'
          ? {
            ...entry,
            cost: {
              inputPer1MUsd: 0,
              outputPer1MUsd: 0,
              cacheReadPer1MUsd: 0,
              cacheWritePer1MUsd: 0,
              currency: 'USD',
            },
          }
          : entry)),
      },
    });
    const controller = new ModelBudgetController(config, makeQuery());
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(true);
    expect(preflight.estimatedRequestCostUsd).toBe(0);
    expect(preflight.blockedEvent).toBeUndefined();
    expect(resolveModelUsageCostRates(config, preflightInput.candidate, 'chat')).toEqual({
      inputPer1MUsd: 0,
      outputPer1MUsd: 0,
      cacheReadPer1MUsd: 0,
      cacheWritePer1MUsd: 0,
      currency: 'USD',
    });
  });

  it('still fails closed when a cost block carries no rates', async () => {
    const dataDir = '/tmp/model-budget-empty-cost';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        models: baseRegistry.models.map(entry => (entry.id === 'chat'
          ? { ...entry, cost: { currency: 'USD' } }
          : entry)),
      },
    });
    const controller = new ModelBudgetController(config, makeQuery());
    const preflight = await controller.evaluatePreflight(preflightInput);

    expect(preflight.allowed).toBe(false);
    expect(preflight.blockedEvent?.reason).toBe('missing_cost_metadata');
  });

  it('keeps tracking-only calls allowed while reporting configured threshold crossings', async () => {
    const dataDir = '/tmp/psfn-model-budget-disabled';
    const baseRegistry = makeConfig(dataDir).modelRegistry!;
    const query = makeQuery({
      ...zeroSpend,
      dailyEstimatedCostUsd: 1,
      monthlyEstimatedCostUsd: 3,
    });
    const controller = new ModelBudgetController(makeConfig(dataDir, {
      modelRegistry: {
        ...baseRegistry,
        budgetPolicy: {
          enabled: false,
          dailyUsdLimit: 1,
          monthlyUsdLimit: 10,
          currency: 'USD',
        },
      },
    }), query);

    await expect(controller.evaluatePreflight(preflightInput)).resolves.toMatchObject({
      allowed: true,
      thresholdEvent: {
        reason: 'daily_budget_exceeded',
        enforcementEnabled: false,
      },
    });
    expect(query.getModelBudgetSpend).toHaveBeenCalledOnce();
  });

  it.each(['daily', 'monthly'] as const)('asks for the size of a tracking-only call only when it could cross the %s limit', async (period) => {
    const dataDir = '/tmp/psfn-model-budget-tracking-size';
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...makeConfig(dataDir).modelRegistry!,
        budgetPolicy: { enabled: false, dailyUsdLimit: 1, monthlyUsdLimit: 1, currency: 'USD' },
      },
    });
    const preflightAt = async (spentUsd: number, contextWindow?: number) => {
      const estimatedInputTokens = vi.fn(() => 1_000);
      const query = makeQuery({ ...zeroSpend, [`${period}EstimatedCostUsd`]: spentUsd });
      const { allowed, thresholdEvent } = await new ModelBudgetController(config, query).evaluatePreflight({
        ...preflightInput,
        candidate: { ...preflightInput.candidate, contextWindow },
        estimatedInputTokens,
      });
      expect(allowed).toBe(true);
      return { asked: estimatedInputTokens.mock.calls.length, thresholdEvent };
    };

    // At $1 per million tokens the call costs $0.002, and $0.1 if it filled its context window.
    expect(await preflightAt(0.5, 99_000)).toEqual({ asked: 0, thresholdEvent: undefined });
    expect(await preflightAt(0.95, 99_000)).toEqual({ asked: 1, thresholdEvent: undefined });
    expect(await preflightAt(0.999, 99_000)).toMatchObject({
      asked: 1,
      thresholdEvent: { reason: `${period}_budget_exceeded`, estimatedRequestCostUsd: 0.002 },
    });
    // Without a known window the call can be of any size.
    expect(await preflightAt(0.5)).toEqual({ asked: 1, thresholdEvent: undefined });
  });
});

describe('resolveModelUsageCostRatesForIdentity', () => {
  it('trusts an exact routed slot identity even when the settlement purpose differs', () => {
    const dataDir = '/tmp/psfn-model-budget-routed-slot-rate-resolution';
    const config = makeConfig(dataDir);

    expect(resolveModelUsageCostRates(config, {
      provider: 'openrouter',
      model: 'z-ai/glm-5',
      maxTokens: 1_000,
      slotKey: 'chat',
    }, 'background')).toEqual({
      inputPer1MUsd: 1,
      outputPer1MUsd: 1,
      currency: 'USD',
    });
  });

  it('uses only an exact canonical provider and model identity match', () => {
    const dataDir = '/tmp/psfn-model-budget-rate-resolution';
    const base = makeConfig(dataDir);
    const config = makeConfig(dataDir, {
      modelRegistry: {
        ...base.modelRegistry!,
        models: [
          ...base.modelRegistry!.models,
          {
            id: 'embedding',
            rank: 30,
            identity: {
              provider: 'api',
              model: 'text-embedding-3-small',
              source: { type: 'api' },
            },
            purposes: [{ purpose: 'memory', primary: true }],
            cost: {
              inputPer1MUsd: 2,
              cacheReadPer1MUsd: 0.2,
              currency: 'USD',
            },
          },
        ],
      },
    });

    expect(resolveModelUsageCostRatesForIdentity(config, {
      provider: 'api',
      model: 'text-embedding-3-small',
    })).toEqual({
      inputPer1MUsd: 2,
      cacheReadPer1MUsd: 0.2,
      currency: 'USD',
    });
    expect(resolveModelUsageCostRatesForIdentity(config, {
      provider: 'openai',
      model: 'text-embedding-3-small',
    })).toBeUndefined();
    expect(resolveModelUsageCostRatesForIdentity(config, {
      provider: 'api',
      model: 'text-embedding-3-small',
      slotKey: 'chat',
    })).toBeUndefined();
  });

  it('fails closed for ambiguous exact identities regardless of registry order', () => {
    const dataDir = '/tmp/psfn-model-budget-ambiguous-rate-resolution';
    const base = makeConfig(dataDir);
    const pricedEntry = {
      id: 'embedding-priced',
      rank: 30,
      identity: {
        provider: 'api',
        model: 'text-embedding-3-small',
        source: { type: 'api' as const },
      },
      purposes: [{ purpose: 'memory' as const, primary: true }],
      cost: {
        inputPer1MUsd: 2,
        currency: 'USD',
      },
    };
    const unpricedEntry = {
      id: 'embedding-unpriced',
      rank: 40,
      identity: {
        provider: 'api',
        model: 'text-embedding-3-small',
        source: { type: 'api' as const },
      },
      purposes: [{ purpose: 'chat' as const, primary: false }],
    };

    for (const ambiguousEntries of [
      [pricedEntry, unpricedEntry],
      [unpricedEntry, pricedEntry],
    ]) {
      const config = makeConfig(dataDir, {
        modelRegistry: {
          ...base.modelRegistry!,
          models: [
            ...base.modelRegistry!.models,
            ...ambiguousEntries,
          ],
        },
      });

      expect(resolveModelUsageCostRatesForIdentity(config, {
        provider: 'api',
        model: 'text-embedding-3-small',
      })).toBeUndefined();
      expect(findRegistryEntryByProviderModel(
        config,
        'api',
        'text-embedding-3-small',
      )).toBeUndefined();
    }
  });

  it('fails closed for model-only ambiguity across providers regardless of registry order', () => {
    const dataDir = '/tmp/psfn-model-budget-model-only-ambiguity';
    const base = makeConfig(dataDir);
    const apiEntry = {
      id: 'embedding-api',
      rank: 30,
      identity: {
        provider: 'api',
        model: 'text-embedding-3-small',
        source: { type: 'api' as const },
      },
      purposes: [{ purpose: 'memory' as const, primary: true }],
    };
    const openAiEntry = {
      id: 'embedding-openai',
      rank: 40,
      identity: {
        provider: 'openai',
        model: 'text-embedding-3-small',
        source: { type: 'openai' as const },
      },
      purposes: [{ purpose: 'memory' as const, primary: false }],
    };

    for (const ambiguousEntries of [
      [apiEntry, openAiEntry],
      [openAiEntry, apiEntry],
    ]) {
      const config = makeConfig(dataDir, {
        modelRegistry: {
          ...base.modelRegistry!,
          models: [
            ...base.modelRegistry!.models,
            ...ambiguousEntries,
          ],
        },
      });

      expect(findRegistryEntryByModelId(config, 'text-embedding-3-small'))
        .toBeUndefined();
      expect(findRegistryEntryByProviderModel(config, 'api', 'text-embedding-3-small')?.id)
        .toBe('embedding-api');
      expect(findRegistryEntryByProviderModel(config, 'openai', 'text-embedding-3-small')?.id)
        .toBe('embedding-openai');
    }
  });
});

describe('ModelBudgetController in-flight reservations (psfn-framework-z18rx)', () => {
  const nowMs = Date.parse('2026-03-06T10:00:00.000Z');
  const spend = (dailyEstimatedCostUsd: number) => ({
    dayKey: '2026-03-06',
    monthKey: '2026-03',
    dailyEstimatedCostUsd,
    monthlyEstimatedCostUsd: dailyEstimatedCostUsd,
    dailyUnknownCostAttempts: 0,
    monthlyUnknownCostAttempts: 0,
  });
  // 1,000 input + 1,000 output tokens at $1/M: each admission holds $0.002.
  const input = {
    candidate: { provider: 'openrouter', model: 'z-ai/glm-5', maxTokens: 1000, slotKey: 'chat' },
    purpose: 'chat' as const,
    service: 'chat',
    process: 'agent.turn.prompt',
    estimatedInputTokens: () => 1000,
    estimatedOutputTokens: 1000,
    correlation: { companionId: 'companion-a' },
    nowMs,
  };
  const controllerWithLimit = (dailyUsdLimit: number, query: ModelUsageBudgetQueryPort) => {
    const dataDir = '/tmp/psfn-model-budget-reservations';
    const registry = makeConfig(dataDir).modelRegistry!;
    return new ModelBudgetController(makeConfig(dataDir, {
      modelRegistry: {
        ...registry,
        budgetPolicy: { enabled: true, dailyUsdLimit, monthlyUsdLimit: 10, currency: 'USD' },
      },
    }), query);
  };

  it('holds each admitted worst case until it is released', async () => {
    const controller = controllerWithLimit(0.005, { getModelBudgetSpend: async () => spend(0) });
    const first = await controller.admit(input);
    const second = await controller.admit(input);
    expect(first.allowed && second.allowed).toBe(true);
    expect(first.reservation?.amountUsd).toBeCloseTo(0.002, 9);
    await expect(controller.admit(input)).resolves.toMatchObject({
      allowed: false,
      reservation: null,
      blockedEvent: { reason: 'daily_budget_exceeded' },
    });
    // A plain preflight counts the holds but takes none of its own.
    await expect(controller.evaluatePreflight(input)).resolves.toMatchObject({ allowed: false });
    first.reservation?.release();
    first.reservation?.release();
    const third = await controller.admit(input);
    expect(third.allowed).toBe(true);
    await expect(controller.admit(input)).resolves.toMatchObject({ allowed: false });
  });

  it('admits concurrent calls one headroom at a time even when every spend read is the same snapshot', async () => {
    const controller = controllerWithLimit(0.005, { getModelBudgetSpend: async () => spend(0) });
    const admissions = await Promise.all(Array.from({ length: 5 }, async () => await controller.admit(input)));
    expect(admissions.filter(admission => admission.allowed)).toHaveLength(2);
  });

  it('keeps counting a hold released while a concurrent spend read may have missed its booking', async () => {
    let answerPendingRead: ((value: ReturnType<typeof spend>) => void) | undefined;
    const reads: Array<() => Promise<ReturnType<typeof spend>>> = [
      async () => spend(0),
      async () => await new Promise(resolve => { answerPendingRead = resolve; }),
      // The booking came in under its worst case.
      async () => spend(0.0009),
    ];
    const controller = controllerWithLimit(0.003, {
      getModelBudgetSpend: async () => await reads.shift()!(),
    });
    const booked = await controller.admit(input);
    expect(booked.allowed).toBe(true);

    const concurrent = controller.admit(input);
    await vi.waitFor(() => expect(answerPendingRead).toBeDefined());
    // The first call's usage commits after the concurrent read ran, then it releases.
    booked.reservation?.release();
    answerPendingRead!(spend(0));
    await expect(concurrent).resolves.toMatchObject({
      allowed: false,
      blockedEvent: { reason: 'daily_budget_exceeded' },
    });

    // A read that starts after the release sees the booking itself; the hold is gone.
    await expect(controller.admit(input)).resolves.toMatchObject({ allowed: true });
    expect(reads).toHaveLength(0);
  });

  it('keeps one companion\'s holds out of another companion\'s admission', async () => {
    const controller = controllerWithLimit(0.003, { getModelBudgetSpend: async () => spend(0) });
    expect((await controller.admit(input)).allowed).toBe(true);
    expect((await controller.admit({ ...input, correlation: { companionId: 'companion-b' } })).allowed).toBe(true);
    expect((await controller.admit(input)).allowed).toBe(false);
  });
});

describe('ModelBudgetController threshold events under in-flight holds (psfn-framework-z18rx)', () => {
  const nowMs = Date.parse('2026-03-06T10:00:00.000Z');
  const zeroSpend = {
    dayKey: '2026-03-06',
    monthKey: '2026-03',
    dailyEstimatedCostUsd: 0,
    monthlyEstimatedCostUsd: 0,
    dailyUnknownCostAttempts: 0,
    monthlyUnknownCostAttempts: 0,
  };
  const input = {
    candidate: { provider: 'openrouter', model: 'z-ai/glm-5', maxTokens: 1000, slotKey: 'chat' },
    purpose: 'chat' as const,
    service: 'chat',
    process: 'agent.turn.prompt',
    estimatedInputTokens: () => 1000,
    estimatedOutputTokens: 1000,
    correlation: { companionId: 'companion-a' },
    nowMs,
  };

  it('refuses a call the holds push over the limit without raising the booked-spend threshold', async () => {
    const dataDir = '/tmp/psfn-model-budget-threshold-holds';
    const registry = makeConfig(dataDir).modelRegistry!;
    const controller = new ModelBudgetController(makeConfig(dataDir, {
      modelRegistry: {
        ...registry,
        budgetPolicy: { enabled: true, dailyUsdLimit: 0.003, monthlyUsdLimit: 10, currency: 'USD' },
      },
    }), { getModelBudgetSpend: async () => zeroSpend });
    expect((await controller.admit(input)).allowed).toBe(true);
    const refused = await controller.admit(input);
    expect(refused).toMatchObject({ allowed: false, blockedEvent: { reason: 'daily_budget_exceeded' } });
    expect(refused.thresholdEvent).toBeUndefined();
  });
});
