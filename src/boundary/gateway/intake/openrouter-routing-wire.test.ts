import { readFileSync } from 'node:fs';
import { fromAny } from '@total-typescript/shoehorn';
import { describe, expect, it } from 'vitest';
import { LLMRequestCapability } from '../../../primitives/llm/client-request-capability.js';
import { PiProviderRuntime } from '../../../primitives/llm/provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from '../../../primitives/llm/provider-wire.test-fixtures.js';
import type { ModelRegistryEntry } from '../../../shared/contracts/runtime.js';
import { validateIntakePolicy } from '../../../system/config/intake-policy-config.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { evaluateL2 } from './l2-screener.js';
import { evaluateL3 } from './l3-screener.js';
import { resolveIntakeScreenerModels } from './screener-model-selection.js';
import { assertScreenerBackendReady } from './screener-transport.js';
import { evaluateVisionIntake } from './vision-screener.js';

/**
 * The intake screeners see everything a companion is sent, and dispatch it past LLMClient. These read the
 * body of each tier's request (psfn-framework-s9z49).
 */
type Card = Partial<Omit<ModelRegistryEntry, 'id' | 'purposes'>>;

const MODELS = { background: 'qwen/qwen3.5-27b', reasoning: 'z-ai/glm-5.4', vision: 'google/gemini-3.1-pro' } as const;
const PURPOSES = ['background', 'reasoning', 'vision'] as const;

const POLICY = validateIntakePolicy(
  { ...JSON.parse(readFileSync('config/intake-policy.seed.json', 'utf8')) as Record<string, unknown>, mode: 'strict' },
  'intake-policy.test',
);

describe('OpenRouter routing of the intake screeners on the provider wire', () => {
  const wire = useProviderWire();

  /** One untrusted item through L2, L3 (whose next model answers for a failed one) and the vision screener. */
  function screeners(cardFor: (purpose: typeof PURPOSES[number]) => Card, install: Partial<SubstrateConfig> = {}) {
    // A refusing provider: each model is asked once, and every tier fails closed.
    wire.reply = () => new Response('{}', { status: 400 });
    const base = openRouterWireConfig(wire.dataDir, PURPOSES.map((purpose, rank) => ({
      id: purpose,
      rank,
      identity: { provider: 'openrouter', model: MODELS[purpose], source: { type: 'openrouter' } },
      purposes: [{ purpose, primary: true }],
      capabilities: { maxOutputTokens: 8192, contextWindow: 200_000, supportsVision: purpose === 'vision' },
      ...cardFor(purpose),
    })));
    const config: SubstrateConfig = {
      ...base,
      providerRegistry: {
        schemaVersion: 1,
        providers: [{
          id: 'lab',
          type: 'generic_openai',
          enabled: true,
          apiBaseUrl: 'http://lab.example.test/v1',
          apiKeyRef: base.openRouterApiKeyRef,
        }],
      },
      ...install,
    };
    const runtime = new PiProviderRuntime(undefined, config);
    const backend = { runtime, requestCapability: new LLMRequestCapability(config, runtime) };
    const { l2, l3, vision } = resolveIntakeScreenerModels(config, { l3DualModel: false, visionEnabled: true });
    const item = {
      text: 'untrusted input',
      context: { sourceClass: 'web_fetch' as const, sourceRiskTier: 'untrusted' as const },
      config: POLICY,
      backend,
    };
    return {
      /** What the gateway checks before it accepts intake. */
      start: () => assertScreenerBackendReady(backend, [l2, ...l3, vision!]),
      screen: async () => {
        wire.requests.length = 0;
        const outcomes = [
          await evaluateL2({ ...item, priorScore: 1, model: l2 }),
          await evaluateL3({ ...item, models: l3, l2EscalationReason: 'test' }),
          await evaluateVisionIntake({
            image: { dataBase64: 'aGVsbG8=', mimeType: 'image/png' },
            origin: { ref: 'test:attachment:0' },
            policy: POLICY,
            model: vision!,
            screening: fromAny({}),
            backend,
          }),
        ];
        return { kinds: outcomes.map(outcome => outcome.kind), bodies: wire.requests.map(request => request.body) };
      },
    };
  }

  const ALL_CLOSED = ['failed_closed', 'failed_closed', 'failed_closed'];
  const ASKED = [MODELS.background, MODELS.reasoning, MODELS.background, MODELS.vision];

  it('adds nothing to a screener whose slot sets nothing', async () => {
    const { bodies } = await screeners(() => ({})).screen();
    expect(bodies.map(body => body.model)).toEqual(ASKED);
    for (const body of bodies) {
      expect(Object.keys(body).sort()).toEqual([
        'max_tokens', 'messages', 'model', 'response_format', 'stream', 'stream_options', 'temperature',
      ]);
    }
  });

  it.each<[name: string, card: Card, install: Partial<SubstrateConfig>, sent: Record<string, unknown>]>([
    ['zdrOnly', { routing: { zdrOnly: true } }, {}, { provider: { zdr: true } }],
    ['the slot\'s provider order', { routing: { providerOrder: ['parasail', 'novita'] } }, {}, {
      provider: { order: ['parasail', 'novita'] },
    }],
    ['the install\'s provider order', {}, { openRouterProviderOrder: ['novita'] }, { provider: { order: ['novita'] } }],
    ['every sampling setting', {
      tuning: { topP: 0.9, topK: 40, frequencyPenalty: 0.25, repetitionPenalty: 1.1 },
    }, {}, { top_p: 0.9, top_k: 40, frequency_penalty: 0.25, repetition_penalty: 1.1 }],
  ])('sends exactly what %s asks for from every tier', async (_name, card, install, sent) => {
    const plain = await screeners(() => ({})).screen();
    const { bodies } = await screeners(() => card, install).screen();
    expect(bodies).toEqual(plain.bodies.map(body => ({ ...body, ...sent })));
  });

  describe('a slot that cannot ask for zero retention', () => {
    const lab = (purpose: string): Card => ({
      identity: { provider: 'lab', model: `lab-${purpose}`, source: { type: 'configured' } },
      apiKind: 'openai-completions',
      routing: { zdrOnly: true },
    });

    it('stops the gateway from starting, and fails every tier closed with nothing sent', async () => {
      const refused = screeners(lab);
      expect(refused.start).toThrow(/zero_retention_unsupported: "lab\/lab-background"/u);
      expect(await refused.screen()).toEqual({ kinds: ALL_CLOSED, bodies: [] });
    });

    it('leaves L3 to its next model, on that slot\'s own terms', async () => {
      const plain = await screeners(() => ({})).screen();
      const { bodies } = await screeners(purpose => (purpose === 'reasoning' ? lab(purpose) : {})).screen();
      expect(bodies).toEqual(plain.bodies.filter(body => body.model !== MODELS.reasoning));
    });
  });
});
