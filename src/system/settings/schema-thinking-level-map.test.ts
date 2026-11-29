import { describe, expect, it } from 'vitest';
import { CANONICAL_MODEL_PURPOSES } from '../../shared/contracts/runtime.js';
import { normalizeCanonicalModelRegistry } from './schema-model-registry.js';

const GLM_53_LEVELS = { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'max' };

function registryWith(
  capabilities: Record<string, unknown>,
  tuning: Record<string, unknown> = { maxOutputTokens: 8192 },
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    models: [{
      id: 'glm',
      rank: 1,
      apiKind: 'openai-completions',
      identity: { provider: 'zai-coding-plan', model: 'glm-5.3', source: { type: 'generic_openai' } },
      purposes: CANONICAL_MODEL_PURPOSES.map(purpose => ({ purpose, primary: true })),
      capabilities: { maxOutputTokens: 131072, contextWindow: 200000, ...capabilities },
      tuning,
    }],
  };
}

const normalize = (registry: Record<string, unknown>) => normalizeCanonicalModelRegistry(registry);

describe('models.json capabilities.thinkingLevelMap (psfn-framework-rb7v1)', () => {
  it('keeps a complete map of provider effort names', () => {
    const registry = normalize(registryWith({ thinkingLevelMap: { ...GLM_53_LEVELS, low: ' low ' } }));
    expect(registry.models[0]?.capabilities?.thinkingLevelMap).toEqual(GLM_53_LEVELS);
  });

  it('accepts a map next to supportsReasoning true, and without off', () => {
    const { off: _off, ...withoutOff } = GLM_53_LEVELS;
    expect(normalize(registryWith({ supportsReasoning: true, thinkingLevelMap: withoutOff }))
      .models[0]?.capabilities?.thinkingLevelMap).toEqual(withoutOff);
  });

  it('rejects a map that leaves an effort level out', () => {
    const { medium: _medium, ...missing } = GLM_53_LEVELS;
    expect(() => normalize(registryWith({ thinkingLevelMap: missing })))
      .toThrow('thinkingLevelMap.medium: every effort level must be listed');
  });

  it('rejects unknown levels, malformed values and an all-null map', () => {
    expect(() => normalize(registryWith({ thinkingLevelMap: { ...GLM_53_LEVELS, max: 'max' } })))
      .toThrow('thinkingLevelMap.max: unknown level');
    expect(() => normalize(registryWith({ thinkingLevelMap: { ...GLM_53_LEVELS, high: 3 } })))
      .toThrow('thinkingLevelMap.high: expected a non-empty string or null');
    expect(() => normalize(registryWith({ thinkingLevelMap: { ...GLM_53_LEVELS, high: '' } })))
      .toThrow('thinkingLevelMap.high: expected a non-empty string or null');
    expect(() => normalize(registryWith({
      thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null },
    }))).toThrow('at least one effort level must name a provider value');
    expect(() => normalize(registryWith({ thinkingLevelMap: ['low'] })))
      .toThrow('thinkingLevelMap: expected object');
  });

  it('rejects a map that contradicts the card', () => {
    expect(() => normalize(registryWith({ supportsReasoning: false, thinkingLevelMap: GLM_53_LEVELS })))
      .toThrow('thinkingLevelMap declares a reasoning model, but supportsReasoning is false');
    expect(() => normalize(registryWith({ thinkingLevelMap: GLM_53_LEVELS }, { maxOutputTokens: 8192, thinkingEnabled: false })))
      .toThrow('reasoning cannot be switched off');
  });
});
