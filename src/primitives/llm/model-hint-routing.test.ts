import { describe, expect, it } from 'vitest';
import type { CanonicalModelPurpose, CanonicalModelRegistry, ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  mergeModelHints,
  normalizeModelHint,
  resolveCandidates,
  resolveModelSelectionSlotForPurpose,
  UnknownModelSelectionSlotError,
} from './model-hint-routing.js';
import { ModelBudgetController, resolveModelUsageCostRatesForIdentity } from './model-budget.js';
import { resolveRoutingCandidateForRegistryEntry } from './routing.js';

interface RegistryModelInput {
  id: string;
  enabled?: boolean;
  rank: number;
  provider: string;
  model: string;
  maxOutputTokens: number;
  contextWindow: number;
  supportsVision?: boolean;
  purposes: Array<{ purpose: CanonicalModelPurpose; primary: boolean }>;
}

function makeRegistry(models: RegistryModelInput[]): CanonicalModelRegistry {
  return {
    schemaVersion: 1,
    models: models.map((model): ModelRegistryEntry => ({
      id: model.id,
      ...(model.enabled === false ? { enabled: false } : {}),
      rank: model.rank,
      identity: {
        provider: model.provider,
        model: model.model,
        source: { type: model.provider },
      },
      purposes: model.purposes,
      capabilities: {
        maxOutputTokens: model.maxOutputTokens,
        contextWindow: model.contextWindow,
        ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
      },
      tuning: {
        maxOutputTokens: model.maxOutputTokens,
        contextWindow: model.contextWindow,
      },
    })),
  };
}

function makeBaseRegistry(): CanonicalModelRegistry {
  return makeRegistry([
    {
      id: 'chat-primary',
      rank: 20,
      provider: 'openrouter',
      model: 'chat/model',
      maxOutputTokens: 8192,
      contextWindow: 128_000,
      purposes: [
        { purpose: 'chat', primary: true },
        { purpose: 'summary', primary: true },
        { purpose: 'reasoning', primary: true },
        { purpose: 'longContext', primary: true },
        { purpose: 'moa', primary: true },
      ],
    },
    {
      id: 'vision-primary',
      rank: 24,
      provider: 'openrouter',
      model: 'vision/primary',
      maxOutputTokens: 4096,
      contextWindow: 128_000,
      supportsVision: true,
      purposes: [{ purpose: 'vision', primary: true }],
    },
    {
      id: 'vision-flash',
      rank: 25,
      provider: 'openrouter',
      model: 'vision/flash',
      maxOutputTokens: 4096,
      contextWindow: 96_000,
      supportsVision: true,
      purposes: [{ purpose: 'vision', primary: false }],
    },
    {
      id: 'background-primary',
      rank: 30,
      provider: 'openrouter',
      model: 'background/model',
      maxOutputTokens: 2048,
      contextWindow: 64_000,
      purposes: [
        { purpose: 'background', primary: true },
        { purpose: 'extraction', primary: true },
        { purpose: 'memory', primary: true },
        { purpose: 'import_processing', primary: true },
      ],
    },
  ]);
}

function makeConfig(overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  return {
    primaryModel: 'chat/model',
    primaryProvider: 'openrouter',
    extractionModel: 'background/model',
    extractionProvider: 'openrouter',
    primaryMaxTokens: 8192,
    extractionMaxTokens: 2048,
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir: './data',
    databasePath: './data/test.db',
    extractionInterval: 5,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    modelRoster: {},
    modelRegistry: makeBaseRegistry(),
    ...overrides,
  } as SubstrateConfig;
}

describe('normalizeModelHint slotKey', () => {
  it('carries a trimmed slot key and treats slotKey-only hints as non-empty', () => {
    expect(normalizeModelHint({ slotKey: ' vision-flash ' })).toEqual({ slotKey: 'vision-flash' });
  });

  it('still collapses fully empty hints', () => {
    expect(normalizeModelHint({ slotKey: '  ' })).toBeNull();
  });
});

describe('model hint zdrOnly', () => {
  it('means something only when true', () => {
    expect(normalizeModelHint({ zdrOnly: true })).toEqual({ zdrOnly: true });
    expect(normalizeModelHint({ zdrOnly: false })).toBeNull();
  });

  it('cannot be lifted by a later hint', () => {
    expect(mergeModelHints({ zdrOnly: true }, { model: 'chat/model', zdrOnly: false }))
      .toEqual({ model: 'chat/model', zdrOnly: true });
  });
});

describe('resolveModelSelectionSlotForPurpose', () => {
  it('returns direct purpose selections', () => {
    expect(resolveModelSelectionSlotForPurpose({ chat: 'a', vision: 'b' }, 'vision')).toBe('b');
    expect(resolveModelSelectionSlotForPurpose({ chat: 'a' }, 'background')).toBeUndefined();
    expect(resolveModelSelectionSlotForPurpose(undefined, 'chat')).toBeUndefined();
  });

  it('resolves the context lane through its longContext → background chain, never chat', () => {
    expect(resolveModelSelectionSlotForPurpose({ longContext: 'lc', background: 'bg' }, 'context')).toBe('lc');
    expect(resolveModelSelectionSlotForPurpose({ background: 'bg' }, 'context')).toBe('bg');
    expect(resolveModelSelectionSlotForPurpose({ chat: 'big-brain' }, 'context')).toBeUndefined();
  });
});

describe('resolveCandidates per-companion model selection (23pp)', () => {
  it('is byte-identical to purpose routing when no hint and no selection are set', () => {
    const config = makeConfig();
    const withoutHint = resolveCandidates(config, 'vision', undefined);
    expect(withoutHint[0]).toMatchObject({ model: 'vision/primary', provider: 'openrouter' });
  });

  it('leads the lane with the config-level selection and keeps the fallback chain', () => {
    const config = makeConfig({ modelPurposeSelection: { vision: 'vision-flash' } });
    const candidates = resolveCandidates(config, 'vision', undefined);
    expect(candidates[0]).toMatchObject({ model: 'vision/flash', provider: 'openrouter' });
    // Registry-primary vision model remains as fallback — selection is not a pin.
    expect(candidates.some((candidate) => candidate.model === 'vision/primary')).toBe(true);
  });

  it('resolves a hint-transported slot key (agent→gateway wire) to the registry model', () => {
    const config = makeConfig();
    const candidates = resolveCandidates(config, 'vision', { slotKey: 'vision-flash' });
    expect(candidates[0]).toMatchObject({ model: 'vision/flash', provider: 'openrouter' });
  });

  it('preserves wire slot attribution when the agent also pins the resolved model identity', () => {
    const config = makeConfig({ multiCompanion: true });
    const candidates = resolveCandidates(config, 'vision', {
      slotKey: 'vision-flash',
      model: 'vision/flash',
      provider: 'openrouter',
      pin: true,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      slotKey: 'vision-flash',
      model: 'vision/flash',
      provider: 'openrouter',
    });
  });

  it('rejects a selected text-only slot for the vision lane before provider dispatch', () => {
    const config = makeConfig({ modelPurposeSelection: { vision: 'chat-primary' } });

    expect(() => resolveCandidates(config, 'vision', undefined))
      .toThrow(/vision_purpose_resolved_non_vision_model.*chat\/model/s);
  });

  it('rejects an explicit text-only model hint for the vision lane', () => {
    const config = makeConfig();

    expect(() => resolveCandidates(config, 'vision', {
      model: 'openrouter:chat/model',
    })).toThrow(/vision_purpose_resolved_non_vision_model.*chat\/model/s);
  });

  it('lets two companions diverge on the same gateway registry', () => {
    const config = makeConfig();
    // Companion A selected vision-flash; companion B uses the registry primary.
    const companionA = resolveCandidates(config, 'vision', { slotKey: 'vision-flash' });
    const companionB = resolveCandidates(config, 'vision', undefined);
    expect(companionA[0]?.model).toBe('vision/flash');
    expect(companionB[0]?.model).toBe('vision/primary');
    expect(companionA[0]?.model).not.toBe(companionB[0]?.model);
  });

  it('rejects unknown slot keys fail-closed with the valid slot ids', () => {
    const config = makeConfig();
    expect(() => resolveCandidates(config, 'chat', { slotKey: 'no-such-slot' }))
      .toThrow(UnknownModelSelectionSlotError);
    expect(() => resolveCandidates(config, 'chat', { slotKey: 'no-such-slot' }))
      .toThrow(/no-such-slot.*chat-primary, vision-primary, vision-flash, background-primary/s);
  });

  it('ignores an unknown slot key that only describes the model a hint names, unless the slot is required', () => {
    const described = { slotKey: 'no-such-slot', provider: 'openrouter', model: 'background/model', pin: true };
    expect(resolveCandidates(makeConfig(), 'chat', described)).toEqual([
      expect.objectContaining({ slotKey: 'background-primary', model: 'background/model' }),
    ]);
    for (const hint of [{ ...described, slotRequired: true }, { slotKey: 'no-such-slot', model: 'background/model' }]) {
      expect(() => resolveCandidates(makeConfig(), 'chat', hint)).toThrow(UnknownModelSelectionSlotError);
    }
  });

  it('keeps the model a hint names when its slot key belongs to another one', () => {
    expect(resolveCandidates(makeConfig(), 'chat', {
      slotKey: 'background-primary', provider: 'openrouter', model: 'vision/flash', pin: true,
    })).toEqual([expect.objectContaining({ slotKey: 'vision-flash', model: 'vision/flash' })]);
  });

  it('rejects config-level selections that reference disabled entries', () => {
    const registry = makeBaseRegistry();
    const disabledEntry = registry.models.find((entry) => entry.id === 'vision-flash');
    if (!disabledEntry) throw new Error('test registry missing vision-flash');
    (disabledEntry as { enabled?: boolean }).enabled = false;
    const config = makeConfig({
      modelRegistry: registry,
      modelPurposeSelection: { vision: 'vision-flash' },
    });
    expect(() => resolveCandidates(config, 'vision', undefined))
      .toThrow(UnknownModelSelectionSlotError);
  });

  it('gives explicit model hints precedence over the companion selection', () => {
    const config = makeConfig({ modelPurposeSelection: { chat: 'background-primary' } });
    const candidates = resolveCandidates(config, 'chat', {
      model: 'openrouter:explicit/override',
    });
    expect(candidates[0]).toMatchObject({ model: 'explicit/override', provider: 'openrouter' });
    expect(candidates[0]?.model).not.toBe('background/model');
  });

  it('applies the background selection to the background lane', () => {
    const config = makeConfig({ modelPurposeSelection: { background: 'chat-primary' } });
    const candidates = resolveCandidates(config, 'background', undefined);
    expect(candidates[0]).toMatchObject({ model: 'chat/model' });
    expect(candidates.some((candidate) => candidate.model === 'background/model')).toBe(true);
  });

  it('never substitutes the shared config selection on a multi-companion gateway (isolation)', () => {
    // A multi-companion gateway hydrates ONE config whose modelPurposeSelection
    // belongs to whichever companion dir it rooted at. A sibling companion's
    // un-slotted call must get registry-primary routing — byte-identical to a
    // gateway with no selection at all — never the leaked shared value.
    const multiConfig = makeConfig({
      multiCompanion: true,
      modelPurposeSelection: { chat: 'background-primary', vision: 'vision-flash' },
    });
    const baseline = resolveCandidates(makeConfig(), 'chat', undefined);
    const unslotted = resolveCandidates(multiConfig, 'chat', undefined);
    expect(unslotted).toEqual(baseline);
    expect(unslotted[0]).toMatchObject({ model: 'chat/model' });
    expect(resolveCandidates(multiConfig, 'vision', undefined)[0]).toMatchObject({
      model: 'vision/primary',
    });
  });

  it('honors the wire slotKey as the only selection source on a multi-companion gateway', () => {
    const multiConfig = makeConfig({
      multiCompanion: true,
      modelPurposeSelection: { vision: 'chat-primary' },
    });
    // The calling companion's own selection arrives as the wire slotKey and
    // leads the lane; the gateway's config-level value stays inert.
    const candidates = resolveCandidates(multiConfig, 'vision', { slotKey: 'vision-flash' });
    expect(candidates[0]).toMatchObject({ model: 'vision/flash', provider: 'openrouter' });
  });

  it('keeps the config-level fallback for embedded single-companion processes', () => {
    const config = makeConfig({
      multiCompanion: false,
      modelPurposeSelection: { vision: 'vision-flash' },
    });
    expect(resolveCandidates(config, 'vision', undefined)[0]).toMatchObject({
      model: 'vision/flash',
    });
  });

  it('honors pin on a slot-key hint (selection candidate only)', () => {
    const config = makeConfig();
    const candidates = resolveCandidates(config, 'vision', { slotKey: 'vision-flash', pin: true });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ model: 'vision/flash' });
  });

  it('uses the exact selected slot when duplicate model identities carry distinct metadata', () => {
    const registry = makeBaseRegistry();
    registry.models.push({
      id: 'chat-duplicate-custom-route',
      rank: 99,
      identity: {
        provider: 'openrouter',
        model: 'chat/model',
        source: {
          type: 'openrouter',
          baseUrl: 'https://selected-slot.example.test/v1',
        },
      },
      purposes: [{ purpose: 'vision', primary: false }],
      capabilities: {
        maxOutputTokens: 1234,
        contextWindow: 32_000,
        supportsVision: true,
      },
      tuning: {
        maxOutputTokens: 1234,
        contextWindow: 32_000,
        temperature: 0.17,
      },
    });
    const config = makeConfig({
      modelRegistry: registry,
      openRouterApiBaseUrl: 'https://global-openrouter.example.test/v1',
    });

    expect(resolveCandidates(config, 'vision', {
      slotKey: 'chat-duplicate-custom-route',
    })[0]).toMatchObject({
      slotKey: 'chat-duplicate-custom-route',
      provider: 'openrouter',
      model: 'chat/model',
      maxTokens: 1234,
      contextWindow: 32_000,
      supportsVision: true,
      temperature: 0.17,
      requestBaseUrl: 'https://selected-slot.example.test/v1',
    });
  });

  it('bounds an explicit completion hint to the selected model output capability', () => {
    const config = makeConfig();

    expect(resolveCandidates(config, 'chat', {
      model: 'chat/model',
      provider: 'openrouter',
      maxTokens: 214_404,
    })[0]).toMatchObject({
      model: 'chat/model',
      provider: 'openrouter',
      maxTokens: 8192,
    });
  });

  it('validates but does not let a companion selection override the global local import route', () => {
    const config = makeConfig({
      importProcessingRouteMode: 'local_endpoint',
      importProcessingLocalEndpointUrl: 'http://127.0.0.1:9000/v1',
      importProcessingLocalModel: 'private-import-model',
      modelPurposeSelection: { import_processing: 'chat-primary' },
    });
    const baseline = resolveCandidates({
      ...config,
      modelPurposeSelection: undefined,
    }, 'import_processing', undefined);

    expect(resolveCandidates(config, 'import_processing', undefined)).toEqual(baseline);
    expect(resolveCandidates(config, 'import_processing', {
      slotKey: 'chat-primary',
    })).toEqual(baseline);
    expect(baseline).toEqual([
      expect.objectContaining({
        provider: 'local_endpoint',
        model: 'private-import-model',
        requestBaseUrl: 'http://127.0.0.1:9000/v1',
        importRouteMode: 'local_endpoint',
      }),
    ]);
    expect(() => resolveCandidates(config, 'import_processing', {
      slotKey: 'not-a-slot',
    })).toThrow(UnknownModelSelectionSlotError);
  });

  it('still applies an import selection to the remote background route', () => {
    const config = makeConfig({
      importProcessingRouteMode: 'background',
      modelPurposeSelection: { import_processing: 'chat-primary' },
    });

    expect(resolveCandidates(config, 'import_processing', undefined)[0]).toMatchObject({
      slotKey: 'chat-primary',
      provider: 'openrouter',
      model: 'chat/model',
      importRouteMode: 'background',
    });
  });
});

describe('resolveCandidates hinted reasoning', () => {
  const CARDS: Record<string, Pick<ModelRegistryEntry, 'capabilities' | 'tuning'>> = {
    silent: {},
    low: { tuning: { thinkingEffort: 'low' } },
    none: { tuning: { thinkingEffort: 'none' } },
    'switched-on': { tuning: { thinkingEnabled: true } },
    'switched-off': { tuning: { thinkingEnabled: false } },
    reasons: { capabilities: { supportsReasoning: true } },
    'reasons-at-none': { capabilities: { supportsReasoning: true }, tuning: { thinkingEffort: 'none' } },
    'cannot-reason': { capabilities: { supportsReasoning: false } },
    'names-levels': { capabilities: { thinkingLevelMap: { off: null, high: 'high' } } },
  };

  /** A chat lane whose primary says what the given card says, with every card registered beside it. */
  function makeReasoningConfig(primary: string): SubstrateConfig {
    const entry = (id: string, card: string, purposes: ModelRegistryEntry['purposes']): ModelRegistryEntry => ({
      id,
      rank: 10,
      identity: { provider: 'openrouter', model: `vendor/${id}`, source: { type: 'openrouter' } },
      purposes,
      capabilities: { maxOutputTokens: 4096, contextWindow: 64_000, ...CARDS[card]!.capabilities },
      tuning: { maxOutputTokens: 4096, ...CARDS[card]!.tuning },
    });
    return makeConfig({
      modelRegistry: {
        schemaVersion: 1,
        models: [
          entry('lane-primary', primary, [{ purpose: 'chat', primary: true }]),
          ...Object.keys(CARDS).map(id => entry(id, id, [{ purpose: 'background', primary: false }])),
        ],
      },
    });
  }

  it.each(Object.keys(CARDS))('routes a named model by its own card, whatever a "%s" lane primary says', (primary) => {
    const config = makeReasoningConfig(primary);
    for (const entry of config.modelRegistry!.models) {
      const { provider, model } = entry.identity;
      expect(resolveCandidates(config, 'chat', { provider, model, pin: true }))
        .toEqual([resolveRoutingCandidateForRegistryEntry(config, entry)]);
    }
  });

  it.each([
    ['low', { thinkingEffort: 'low' }],
    ['none', { thinkingOffByDefault: true }],
    ['switched-off', { thinkingEnabled: false }],
    ['reasons', {}],
    ['cannot-reason', {}],
    ['names-levels', {}],
  ])('gives a named model without a card the tuning of a "%s" lane, not its capabilities', (primary, tuning) => {
    const [hinted] = resolveCandidates(makeReasoningConfig(primary), 'chat', {
      provider: 'openrouter',
      model: 'vendor/unregistered',
      pin: true,
    });
    const { supportsReasoning, thinkingLevelMap, thinkingEnabled, thinkingEffort, thinkingOffByDefault } = hinted!;
    expect({ supportsReasoning, thinkingLevelMap, thinkingEnabled, thinkingEffort, thinkingOffByDefault })
      .toEqual(tuning);
  });

  it.each(Object.keys(CARDS))('keeps what a "%s" lane primary says for a hint that names no model', (primary) => {
    const config = makeReasoningConfig(primary);
    const [lane] = resolveCandidates(config, 'chat', undefined);
    expect(resolveCandidates(config, 'chat', { maxTokens: 512, pin: true })).toEqual([{ ...lane, maxTokens: 512 }]);
  });
});

describe('resolveCandidates zero-retention demand (s9z49)', () => {
  /** The base registry with a demand on the named slots, plus a disabled slot that makes one. */
  function makeZdrConfig(zdrSlots: string[], overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
    const registry = makeBaseRegistry();
    const models = [...registry.models, {
      ...registry.models[0]!, id: 'retired', enabled: false, identity: { ...registry.models[0]!.identity, model: 'retired/model' },
    }];
    return makeConfig({
      modelRegistry: {
        ...registry,
        models: models.map(entry => (zdrSlots.includes(entry.id) ? { ...entry, routing: { zdrOnly: true } } : entry)),
      },
      ...overrides,
    });
  }
  const demands = (...args: Parameters<typeof resolveCandidates>) => resolveCandidates(...args)
    .map(candidate => [candidate.model, candidate.openRouterZdrOnly === true]);

  it('leaves each registered slot its own terms, hinted or not', () => {
    const config = makeZdrConfig(['vision-primary']);
    expect(demands(config, 'vision', undefined)).toEqual([['vision/primary', true], ['vision/flash', false]]);
    expect(demands(config, 'vision', { provider: 'openrouter', model: 'vision/flash' }))
      .toEqual([['vision/flash', false], ['vision/primary', true]]);
    expect(demands(config, 'vision', { slotKey: 'vision-flash' }))
      .toEqual([['vision/flash', false], ['vision/primary', true]]);
  });

  it('keeps a slot\'s demand whatever the hint says about it', () => {
    const config = makeZdrConfig(['background-primary', 'retired']);
    const hinted = (model: string) => demands(config, 'chat', { provider: 'openrouter', model, pin: true, zdrOnly: false });
    expect(hinted('background/model')).toEqual([['background/model', true]]);
    expect(hinted('retired/model')).toEqual([['retired/model', true]]);
  });

  it('holds a model that is no slot to the demand of its lane', () => {
    const config = makeZdrConfig(['chat-primary']);
    for (const provider of ['openrouter', 'another-provider']) {
      expect(demands(config, 'chat', { provider, model: 'not/registered', pin: true })).toEqual([['not/registered', true]]);
      expect(demands(config, 'background', { provider, model: 'not/registered', pin: true }))
        .toEqual([['not/registered', false]]);
    }
  });

  it('puts a demand on the whole call on the hinted model and on every fallback', () => {
    const everySlot = [['vision/flash', true], ['vision/primary', true]];
    expect(demands(makeZdrConfig([]), 'vision', { slotKey: 'vision-flash', zdrOnly: true })).toEqual(everySlot);
    expect(demands(makeZdrConfig([]), 'vision', { zdrOnly: true })).toEqual([...everySlot].reverse());
  });

  it('puts the import route mode on every import candidate, and on nothing else', () => {
    const config = makeZdrConfig([], { importProcessingRouteMode: 'openrouter_zdr' });
    expect(demands(config, 'import_processing', { provider: 'another-provider', model: 'chat/model' }))
      .toEqual([['chat/model', true], ['background/model', true]]);
    expect(demands(config, 'import_processing', { slotKey: 'background-primary' })).toEqual([['background/model', true]]);
    expect(demands(config, 'background', undefined)[0]).toEqual(['background/model', false]);
  });
});

describe('resolveCandidates hinted slot attribution (iu5dw)', () => {
  function makeFailoverConfig(): SubstrateConfig {
    const registry = makeRegistry([
      {
        id: 'plan-primary',
        rank: 10,
        provider: 'plan-provider',
        model: 'plan-model',
        maxOutputTokens: 8192,
        contextWindow: 128_000,
        purposes: [{ purpose: 'chat', primary: true }],
      },
      {
        id: 'failover-secondary',
        rank: 20,
        provider: 'failover-provider',
        model: 'failover-model',
        maxOutputTokens: 4096,
        contextWindow: 128_000,
        purposes: [{ purpose: 'chat', primary: false }],
      },
    ]);
    return makeConfig({
      primaryModel: 'plan-model',
      primaryProvider: 'plan-provider',
      modelRegistry: {
        ...registry,
        budgetPolicy: { enabled: true, dailyUsdLimit: 5, monthlyUsdLimit: 5, currency: 'USD' },
        models: registry.models.map(entry => ({
          ...entry,
          cost: { inputPer1MUsd: 0.5, outputPer1MUsd: 1, currency: 'USD' },
        })),
      },
    });
  }

  it('carries the slot key of the registry entry the hint retargets to', () => {
    const candidates = resolveCandidates(makeFailoverConfig(), 'chat', {
      provider: 'failover-provider',
      model: 'failover-model',
    });
    expect(candidates[0]).toMatchObject({
      provider: 'failover-provider',
      model: 'failover-model',
      slotKey: 'failover-secondary',
    });
  });

  it('keeps the base slot key when the hint does not change identity', () => {
    const candidates = resolveCandidates(makeFailoverConfig(), 'chat', {
      provider: 'plan-provider',
      model: 'plan-model',
      maxTokens: 1024,
    });
    expect(candidates[0]).toMatchObject({ model: 'plan-model', slotKey: 'plan-primary' });
  });

  it('drops the base slot key for an unregistered override', () => {
    const candidates = resolveCandidates(makeFailoverConfig(), 'chat', {
      provider: 'other-provider',
      model: 'unregistered-model',
    });
    expect(candidates[0]).toMatchObject({ provider: 'other-provider', model: 'unregistered-model' });
    expect(candidates[0]?.slotKey).toBeUndefined();
  });

  it('attributes a shared identity to the slot on the purpose chain, not the first registry match', () => {
    const base = makeFailoverConfig();
    const registry = base.modelRegistry!;
    const config = makeConfig({
      ...base,
      modelRegistry: {
        ...registry,
        models: [
          {
            ...registry.models[1]!,
            id: 'background-twin',
            purposes: [{ purpose: 'background', primary: true }],
            cost: { inputPer1MUsd: 0, outputPer1MUsd: 0, currency: 'USD' },
          },
          ...registry.models,
        ],
      },
    });
    const [chatHint] = resolveCandidates(config, 'chat', {
      provider: 'failover-provider',
      model: 'failover-model',
      pin: true,
    });
    expect(chatHint?.slotKey).toBe('failover-secondary');
    const [backgroundHint] = resolveCandidates(config, 'background', {
      provider: 'failover-provider',
      model: 'failover-model',
      pin: true,
    });
    expect(backgroundHint?.slotKey).toBe('background-twin');
  });

  it('tells two slots apart whose model ids differ only in case', () => {
    const base = makeFailoverConfig();
    const [plan, failover] = base.modelRegistry!.models;
    const cased = { ...failover!, id: 'other-case', identity: { ...failover!.identity, model: 'Failover-Model' } };
    const config = makeConfig({ ...base, modelRegistry: { ...base.modelRegistry!, models: [plan!, cased, failover!] } });
    for (const { id, identity: { provider, model } } of [failover!, cased]) {
      expect(resolveCandidates(config, 'chat', { provider, model })[0]).toMatchObject({ slotKey: id, model });
    }
  });

  it('leaves an ambiguous identity off the purpose chain unattributed', () => {
    const base = makeFailoverConfig();
    const registry = base.modelRegistry!;
    const twin = (id: string) => ({
      ...registry.models[1]!,
      id,
      purposes: [{ purpose: 'background' as const, primary: false }],
    });
    const config = makeConfig({
      ...base,
      modelRegistry: { ...registry, models: [registry.models[0]!, twin('twin-a'), twin('twin-b')] },
    });
    const [hinted] = resolveCandidates(config, 'chat', {
      provider: 'failover-provider',
      model: 'failover-model',
      pin: true,
    });
    expect(hinted?.slotKey).toBeUndefined();
  });

  it('lets the budget gate price a retargeted hint from its own entry', async () => {
    const config = makeFailoverConfig();
    const [hinted] = resolveCandidates(config, 'chat', {
      provider: 'failover-provider',
      model: 'failover-model',
    });
    if (!hinted) throw new Error('expected a hinted candidate');
    const controller = new ModelBudgetController(config, {
      getModelBudgetSpend: async () => ({
        dayKey: '2026-03-06',
        monthKey: '2026-03',
        dailyEstimatedCostUsd: 0,
        monthlyEstimatedCostUsd: 0,
        dailyUnknownCostAttempts: 0,
        monthlyUnknownCostAttempts: 0,
      }),
    });
    const preflight = await controller.evaluatePreflight({
      candidate: hinted,
      purpose: 'chat',
      service: 'chat',
      process: 'agent.turn.prompt',
      estimatedInputTokens: () => 1_000_000,
      estimatedOutputTokens: 0,
      nowMs: Date.parse('2026-03-06T10:00:00.000Z'),
    });
    expect(preflight.allowed).toBe(true);
    expect(preflight.estimatedRequestCostUsd).toBeCloseTo(0.5, 8);
    expect(resolveModelUsageCostRatesForIdentity(config, hinted)).toMatchObject({
      inputPer1MUsd: 0.5,
      outputPer1MUsd: 1,
    });
  });
});
