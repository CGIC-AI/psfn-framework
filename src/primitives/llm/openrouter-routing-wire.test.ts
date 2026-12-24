import { describe, expect, it } from 'vitest';
import type { LLMContext, ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { LLMClient, type LLMClientRuntimeOptions } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';

/**
 * What OpenRouter is told about zero retention, provider order and sampling, read from the whole
 * request body (psfn-framework-s9z49). pi drops an option it does not know without a word, so only the
 * body proves that a setting was sent.
 */
const MODEL = 'z-ai/glm-5.4';
const OTHER_MODEL = 'qwen/qwen3.5-27b';

const CONTEXT: LLMContext = { systemPrompt: 'System', messages: [{ role: 'user', content: 'hello' }] };

type Card = Partial<Omit<ModelRegistryEntry, 'id'>>;

function slot(id: string, card: Card = {}): ModelRegistryEntry {
  return {
    id,
    rank: 10,
    identity: { provider: 'openrouter', model: MODEL, source: { type: 'openrouter' } },
    purposes: [{ purpose: 'chat', primary: true }, { purpose: 'reasoning', primary: true }],
    capabilities: { maxOutputTokens: 8192, contextWindow: 200_000 },
    ...card,
  };
}

/** A card on an OpenAI-compatible endpoint of the operator's own; its id says which API it speaks. */
function labSlot(id: string, api: 'openai-completions' | 'openai-responses', card: Card = {}): ModelRegistryEntry {
  return slot(id, {
    identity: { provider: `lab-${api}`, model: 'lab-model', source: { type: 'configured' } },
    apiKind: api,
    ...card,
  });
}

/** The body of a call whose slot sets nothing. */
function plainBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: 'system', content: 'System' }, { role: 'user', content: 'hello' }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 8192,
  };
}

describe('OpenRouter routing and sampling on the provider wire', () => {
  const wire = useProviderWire();
  const bodies = () => wire.requests.map(request => request.body);

  function clientFor(
    models: ModelRegistryEntry[],
    settings: Partial<SubstrateConfig> = {},
    options: LLMClientRuntimeOptions = {},
  ): LLMClient {
    const base = openRouterWireConfig(wire.dataDir, models);
    const config: SubstrateConfig = {
      ...base,
      retryMaxAttempts: 0,
      providerRegistry: {
        schemaVersion: 1,
        providers: [
          ...(['openai', 'anthropic'] as const).map(type => ({
            id: type, type, enabled: true, apiKeyRef: base.openRouterApiKeyRef,
          })),
          ...(['openai-completions', 'openai-responses'] as const).map(api => ({
            id: `lab-${api}`,
            type: 'generic_openai' as const,
            enabled: true,
            apiBaseUrl: 'http://lab.example.test/v1',
            apiKeyRef: base.openRouterApiKeyRef,
          })),
        ],
      },
      ...settings,
    };
    return new LLMClient(config, {
      runtime: new PiProviderRuntime(undefined, config),
      usageRecorder: { recordUsageEvent: async () => {} },
      ...options,
    });
  }

  const CALLS = [
    ['complete', (client: LLMClient) => client.complete(CONTEXT, 'reasoning')],
    ['stream', (client: LLMClient) => client.stream(CONTEXT)],
  ] as const;

  const SETTINGS: [name: string, card: Card, install: Partial<SubstrateConfig>, sent: Record<string, unknown>][] = [
    ['nothing', {}, {}, {}],
    ['zdrOnly', { routing: { zdrOnly: true } }, {}, { provider: { zdr: true } }],
    ['zdrOnly switched off', { routing: { zdrOnly: false } }, {}, {}],
    ['the slot\'s provider order', { routing: { providerOrder: ['parasail', 'novita'] } }, {}, {
      provider: { order: ['parasail', 'novita'] },
    }],
    ['the install\'s provider order', {}, { openRouterProviderOrder: ['novita'] }, { provider: { order: ['novita'] } }],
    ['both orders', { routing: { providerOrder: ['parasail'] } }, { openRouterProviderOrder: ['novita'] }, {
      provider: { order: ['parasail'] },
    }],
    ['an empty install order', {}, { openRouterProviderOrder: [] }, {}],
    ['zdrOnly and an order', { routing: { zdrOnly: true, providerOrder: ['parasail'] } }, {}, {
      provider: { zdr: true, order: ['parasail'] },
    }],
    ['topP', { tuning: { topP: 0.9 } }, {}, { top_p: 0.9 }],
    ['topK', { tuning: { topK: 40 } }, {}, { top_k: 40 }],
    ['frequencyPenalty', { tuning: { frequencyPenalty: 0.25 } }, {}, { frequency_penalty: 0.25 }],
    ['repetitionPenalty', { tuning: { repetitionPenalty: 1.1 } }, {}, { repetition_penalty: 1.1 }],
    ['everything', {
      routing: { zdrOnly: true, providerOrder: ['parasail'] },
      tuning: { topP: 0.9, topK: 40, frequencyPenalty: 0, repetitionPenalty: 1.1 },
    }, {}, {
      provider: { zdr: true, order: ['parasail'] },
      top_p: 0.9,
      top_k: 40,
      frequency_penalty: 0,
      repetition_penalty: 1.1,
    }],
  ];

  describe.each(CALLS)('%s', (_call, call) => {
    it.each(SETTINGS)('sends exactly what %s asks for', async (_name, card, install, sent) => {
      await call(clientFor([slot('primary', card)], install));
      expect(bodies()).toEqual([{ ...plainBody(MODEL), ...sent }]);
    });

    it.each(SETTINGS)('sends exactly what %s asks for to pi\'s own catalogue entry', async (_name, card, install, sent) => {
      const { max_tokens: maxTokens, ...rest } = plainBody(MODEL);
      await call(clientFor([slot('primary', card)], { ...install, openRouterApiBaseUrl: undefined }));
      expect(bodies()).toEqual([{ ...rest, max_completion_tokens: maxTokens, store: false, ...sent }]);
    });

    it('refuses a zero-retention slot whose provider is not OpenRouter, and sends nothing', async () => {
      const zdr = { routing: { zdrOnly: true } };
      const cards = [
        labSlot('lab-chat', 'openai-completions', zdr),
        labSlot('lab-responses', 'openai-responses', zdr),
        slot('direct', { ...zdr, identity: { provider: 'openai', model: 'gpt-5.4-nano', source: { type: 'openai' } } }),
      ];
      for (const card of cards) {
        await expect(call(clientFor([card])), card.id).rejects.toThrow(/zero-retention/u);
      }
      expect(wire.requests).toEqual([]);
    });

    it('refuses a zero-retention slot on OpenRouter whose catalogue entry speaks an API without the control', async () => {
      // No entry reaches us so today; pi decides that with every update of its catalogue.
      const runtime = new PiProviderRuntime();
      const listed = runtime.getModels.bind(runtime);
      runtime.getModels = provider => listed(provider).map(model => ({ ...model, api: 'openai-responses' }));
      await expect(call(clientFor(
        [slot('zdr', { routing: { zdrOnly: true } })], { openRouterApiBaseUrl: undefined }, { runtime },
      ))).rejects.toThrow(/zero-retention/u);
      expect(wire.requests).toEqual([]);
    });

    it('lets the next slot answer for a refused one, on that slot\'s own terms', async () => {
      await call(clientFor([
        labSlot('refused', 'openai-completions', { rank: 1, routing: { zdrOnly: true, providerOrder: ['parasail'] } }),
        slot('fallback', { rank: 2 }),
      ]));
      expect(bodies()).toEqual([plainBody(MODEL)]);
    });

    it('keeps a demand on the slot that makes it when OpenRouter cannot meet it', async () => {
      wire.reply = ({ body }) => (body.model === MODEL
        ? Response.json({ error: { message: 'No endpoints found matching your data policy', code: 404 } }, { status: 404 })
        : new Response('{}', { status: 400 }));
      await expect(call(clientFor([
        slot('zdr', { rank: 1, routing: { zdrOnly: true } }),
        slot('fallback', { rank: 2, identity: { provider: 'openrouter', model: OTHER_MODEL, source: { type: 'openrouter' } } }),
      ]))).rejects.toThrow();
      expect(bodies()).toEqual([
        { ...plainBody(MODEL), provider: { zdr: true } },
        plainBody(OTHER_MODEL),
      ]);
    });

    it('hands the demand on, when the call goes out through another client that knows the slot without it', async () => {
      const transport = clientFor([slot('primary')]);
      await call(clientFor([slot('primary', { routing: { zdrOnly: true } })], {}, { transport }));
      await call(clientFor([slot('primary')], {}, { transport }));
      expect(bodies()).toEqual([{ ...plainBody(MODEL), provider: { zdr: true } }, plainBody(MODEL)]);
    });

    it('sends sampling, but no OpenRouter routing, to an endpoint of the operator\'s own', async () => {
      const card = { routing: { providerOrder: ['parasail'] }, tuning: { topP: 0.9, topK: 40 } };
      const install = { openRouterProviderOrder: ['novita'] };
      await call(clientFor([labSlot('lab-chat', 'openai-completions', card)], install));
      expect(bodies()).toEqual([{ ...plainBody('lab-model'), top_p: 0.9, top_k: 40 }]);

      wire.requests.length = 0;
      wire.reply = () => new Response('{}', { status: 400 });
      await expect(call(clientFor([labSlot('lab-responses', 'openai-responses', card)], install))).rejects.toThrow();
      expect(bodies()).toEqual([expect.objectContaining({ model: 'lab-model', top_p: 0.9, top_k: 40 })]);
      expect(bodies()[0]).not.toHaveProperty('provider');
    });

    it.each([
      ['openai', 'gpt-5.4-nano'],
      ['anthropic', 'claude-sonnet-4-6'],
    ])('sends %s neither sampling it does not take nor OpenRouter routing', async (provider, model) => {
      wire.reply = () => new Response('{}', { status: 400 });
      await expect(call(clientFor([slot('direct', {
        identity: { provider, model, source: { type: provider } },
        routing: { providerOrder: ['parasail'] },
        tuning: { topP: 0.9, topK: 40, frequencyPenalty: 0.25, repetitionPenalty: 1.1 },
      })]))).rejects.toThrow();
      expect(bodies()).toEqual([expect.objectContaining({ model })]);
      for (const field of ['provider', 'top_p', 'top_k', 'frequency_penalty', 'repetition_penalty']) {
        expect(bodies()[0]).not.toHaveProperty(field);
      }
    });
  });

  it('leaves nothing of one slot\'s routing on pi\'s shared catalogue entry', async () => {
    const client = clientFor([
      slot('private', { purposes: [{ purpose: 'reasoning', primary: true }], routing: { zdrOnly: true } }),
      slot('plain', { purposes: [{ purpose: 'chat', primary: true }] }),
    ], { openRouterApiBaseUrl: undefined });
    await client.complete(CONTEXT, 'reasoning');
    await client.stream(CONTEXT);
    expect(bodies().map(body => body.provider)).toEqual([{ zdr: true }, undefined]);
  });
});
