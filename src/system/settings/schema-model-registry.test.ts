import { describe, expect, it } from 'vitest';
import { CANONICAL_MODEL_PURPOSES } from '../../shared/contracts/runtime.js';
import { normalizeCanonicalModelRegistry } from './schema-model-registry.js';

function makeRegistry(apiKind: unknown = 'openai-responses'): Record<string, unknown> {
  return {
    schemaVersion: 1,
    models: [{
      id: 'shared-router-model',
      rank: 1,
      apiKind,
      identity: {
        provider: 'shared-router',
        model: 'exacto/test-model',
        source: { type: 'configured' },
      },
      purposes: CANONICAL_MODEL_PURPOSES.map((purpose) => ({ purpose, primary: true })),
      capabilities: {
        maxOutputTokens: 8192,
        contextWindow: 128_000,
        supportsReasoning: true,
      },
      tuning: { thinkingEnabled: false },
      routing: { providerOrder: ['provider-a', 'provider-b'], zdrOnly: true },
      cost: { inputPer1MUsd: 1, outputPer1MUsd: 2 },
    }],
  };
}

describe('normalizeCanonicalModelRegistry endpoint metadata', () => {
  it('requires an explicitly opted-in video-capable OpenRouter vision card', () => {
    const settings = makeRegistry('openai-completions');
    const model = (settings.models as Array<Record<string, unknown>>)[0]!;
    const caps = model.capabilities as Record<string, unknown>;
    caps.supportsVideo = true;
    expect(() => normalizeCanonicalModelRegistry(settings)).toThrow('supportsVideo');
    (model.identity as Record<string, unknown>).provider = 'openrouter';
    caps.supportsVision = true;
    expect(normalizeCanonicalModelRegistry(settings).models[0]?.capabilities?.supportsVideo).toBe(true);
    caps.supportsVideo = 'yes';
    expect(() => normalizeCanonicalModelRegistry(settings)).toThrow('expected boolean');
  });

  it('preserves reviewed API, routing, capability, tuning, and cost data', () => {
    const registry = normalizeCanonicalModelRegistry(makeRegistry());

    expect(registry.models[0]).toMatchObject({
      id: 'shared-router-model',
      apiKind: 'openai-responses',
      identity: { provider: 'shared-router', model: 'exacto/test-model' },
      capabilities: { supportsReasoning: true },
      tuning: { thinkingEnabled: false },
      routing: { providerOrder: ['provider-a', 'provider-b'], zdrOnly: true },
      cost: { inputPer1MUsd: 1, outputPer1MUsd: 2 },
    });
  });

  it('carries a declared sampling constraint through normalization', () => {
    // psfn-framework-mlhn3: the constraint is a MODEL-CARD fact. Callers that
    // pin sampling parameters read it here rather than matching provider names.
    const registry = makeRegistry();
    const model = (registry.models as Array<Record<string, unknown>>)[0]!;
    model.capabilities = {
      ...(model.capabilities as Record<string, unknown>),
      rejectsTemperature: true,
    };
    expect(normalizeCanonicalModelRegistry(registry).models[0]?.capabilities)
      .toMatchObject({ rejectsTemperature: true });
  });

  it('leaves the sampling constraint absent for a card that does not declare it', () => {
    expect(normalizeCanonicalModelRegistry(makeRegistry()).models[0]?.capabilities)
      .not.toHaveProperty('rejectsTemperature');
  });

  it('rejects a non-boolean sampling constraint', () => {
    const registry = makeRegistry();
    const model = (registry.models as Array<Record<string, unknown>>)[0]!;
    model.capabilities = {
      ...(model.capabilities as Record<string, unknown>),
      rejectsTemperature: 'only-1',
    };
    expect(() => normalizeCanonicalModelRegistry(registry))
      .toThrow('capabilities.rejectsTemperature: expected boolean');
  });

  it('rejects an unknown API kind', () => {
    expect(() => normalizeCanonicalModelRegistry(makeRegistry('chat-completions')))
      .toThrow('apiKind: expected one of openai-completions, openai-responses');
  });

  it('rejects malformed capability and routing data', () => {
    const badCapability = makeRegistry();
    const capabilityModel = (badCapability.models as Array<Record<string, unknown>>)[0];
    capabilityModel.capabilities = {
      ...(capabilityModel.capabilities as Record<string, unknown>),
      supportsReasoning: 'sometimes',
    };
    expect(() => normalizeCanonicalModelRegistry(badCapability))
      .toThrow('capabilities.supportsReasoning: expected boolean');

    const badRouting = makeRegistry();
    (badRouting.models as Array<Record<string, unknown>>)[0].routing = {
      providerOrder: ['provider-a', 3],
    };
    expect(() => normalizeCanonicalModelRegistry(badRouting))
      .toThrow('routing.providerOrder: expected non-empty strings');
  });

  it.each([
    ['zdr', true],
    ['zdr_only', true],
    ['order', ['provider-a']],
  ])('refuses the mistyped routing key %s instead of dropping what it asks for', (key, value) => {
    const registry = makeRegistry();
    (registry.models as Array<Record<string, unknown>>)[0].routing = { [key]: value };
    expect(() => normalizeCanonicalModelRegistry(registry)).toThrow(`routing.${key}: unsupported key`);
  });

  it.each([['zdrOnly', true], ['providerOrder', ['provider-a']]])('refuses %s beside routing instead of under it', (key, value) => {
    const registry = makeRegistry();
    (registry.models as Array<Record<string, unknown>>)[0][key] = value;
    expect(() => normalizeCanonicalModelRegistry(registry)).toThrow(`${key}: belongs under routing`);
  });

  it('rejects a completion tuning override above the model capability', () => {
    const registry = makeRegistry();
    const model = (registry.models as Array<Record<string, unknown>>)[0];
    model.capabilities = {
      maxOutputTokens: 8192,
      contextWindow: 262_144,
    };
    model.tuning = {
      maxOutputTokens: 214_404,
    };

    expect(() => normalizeCanonicalModelRegistry(registry))
      .toThrow('tuning.maxOutputTokens must not exceed capabilities.maxOutputTokens');
  });

  it('requires complete USD rates for every enabled model when budget enforcement is enabled', () => {
    const incomplete = makeRegistry();
    incomplete.budgetPolicy = {
      enabled: true,
      dailyUsdLimit: 1,
      monthlyUsdLimit: 10,
      currency: 'USD',
    };
    expect(() => normalizeCanonicalModelRegistry(incomplete))
      .toThrow('budgetPolicy.enabled requires complete USD cost rates');

    const complete = makeRegistry();
    complete.budgetPolicy = incomplete.budgetPolicy;
    const model = (complete.models as Array<Record<string, unknown>>)[0];
    model.cost = {
      inputPer1MUsd: 1,
      outputPer1MUsd: 2,
      cacheReadPer1MUsd: 0.1,
      cacheWritePer1MUsd: 1.25,
      currency: 'USD',
    };
    expect(normalizeCanonicalModelRegistry(complete).models[0]?.cost).toEqual(model.cost);
  });

  it('accepts a catalogue-priced slot under an enforced budget only while the owner refresh is on (lomm1)', () => {
    const registry = makeRegistry();
    registry.budgetPolicy = { enabled: true, dailyUsdLimit: 1, monthlyUsdLimit: 10, currency: 'USD' };
    const model = (registry.models as Array<Record<string, unknown>>)[0]!;
    model.pricing = { catalogModel: 'acme/model-7', upstreamProvider: 'ACME' };
    expect(() => normalizeCanonicalModelRegistry(registry)).toThrow('or a refreshed catalogue price');

    registry.pricing = { catalogRefresh: { enabled: true, intervalMinutes: 30, maxAgeMinutes: 120 } };
    const normalized = normalizeCanonicalModelRegistry(registry);
    expect(normalized.pricing).toEqual(registry.pricing);
    expect(normalized.models[0]?.pricing).toEqual({ catalogModel: 'acme/model-7', upstreamProvider: 'acme' });

    registry.pricing = { catalogRefresh: { enabled: false, intervalMinutes: 30, maxAgeMinutes: 120 } };
    expect(() => normalizeCanonicalModelRegistry(registry)).toThrow('or a refreshed catalogue price');
  });

  it('keeps a registry without a refresh policy without one, and rejects a malformed policy (lomm1)', () => {
    expect(normalizeCanonicalModelRegistry(makeRegistry())).not.toHaveProperty('pricing');
    const tooYoung = makeRegistry();
    tooYoung.pricing = { catalogRefresh: { enabled: true, intervalMinutes: 60, maxAgeMinutes: 30 } };
    expect(() => normalizeCanonicalModelRegistry(tooYoung)).toThrow('maxAgeMinutes: expected a positive integer of at least intervalMinutes');
    const extra = makeRegistry();
    extra.pricing = { catalogRefresh: { enabled: true, intervalMinutes: 60, maxAgeMinutes: 60 }, source: 'x' };
    expect(() => normalizeCanonicalModelRegistry(extra)).toThrow('pricing.source: unsupported key');
    const badReference = makeRegistry();
    (badReference.models as Array<Record<string, unknown>>)[0]!.pricing = { catalogModel: 'acme/model-7', price: 1 };
    expect(() => normalizeCanonicalModelRegistry(badReference)).toThrow(/pricing\.price/u);
  });

  it('preserves a reviewed budget accounting cutover and rejects invalid timestamps', () => {
    const valid = makeRegistry();
    valid.budgetPolicy = {
      enabled: false,
      dailyUsdLimit: 1,
      monthlyUsdLimit: 10,
      accountingStartMs: 1_786_634_545_850,
    };

    expect(normalizeCanonicalModelRegistry(valid).budgetPolicy).toMatchObject({
      accountingStartMs: 1_786_634_545_850,
    });

    for (const accountingStartMs of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = makeRegistry();
      invalid.budgetPolicy = {
        enabled: false,
        dailyUsdLimit: 1,
        monthlyUsdLimit: 10,
        accountingStartMs,
      };
      expect(() => normalizeCanonicalModelRegistry(invalid))
        .toThrow('budgetPolicy.accountingStartMs: expected non-negative safe integer');
    }
  });
});
