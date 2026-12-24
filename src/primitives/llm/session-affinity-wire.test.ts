import { describe, expect, it } from 'vitest';
import type {
  CorrelationMetadata,
  LLMContext,
  ModelRegistryEntry,
  ModelRegistryPromptCachingPolicy,
} from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { LLMClient } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';

/** Who and what a call is about, the way callers pass it along. None of it is a provider's business. */
const CORRELATION: Partial<CorrelationMetadata> = {
  companionId: 'raw-companion',
  sessionId: 'raw-session',
  turnId: 'raw-turn',
  requestId: 'raw-request',
  channelId: 'raw-channel',
  toolCallId: 'raw-tool-call',
  conversationId: 'raw-conversation',
  rootInitiationId: 'raw-initiation',
  workloadId: 'raw-workload',
  chargeEventId: 'raw-charge-event',
  chargeRunId: 'raw-charge-run',
  viewerMemorySubjectContactId: 'raw-contact',
  viewerAuthorId: 'raw-author',
};

const HASH = expect.stringMatching(/^psfnpc-[0-9a-f]{24}$/);

/** Dispatches pi's own catalogue entry instead of the endpoint in providers.json. */
const FROM_CATALOGUE = { openRouterApiBaseUrl: undefined };

/** Two generic endpoints, each with the API it speaks as its id. */
const GENERIC = ['openai-completions', 'openai-responses'] as const;

type Route = [
  name: string,
  provider: string,
  model: string,
  settings: Partial<SubstrateConfig>,
  carriers: string[],
  carriersWithLongRetention: string[],
];

/** Every kind of provider a slot can name, with the headers and body fields that get our session id. */
const ROUTES: Route[] = [
  ['OpenRouter', 'openrouter', 'z-ai/glm-5.4', {}, ['x-session-id'], ['prompt_cache_key']],
  ['Claude on OpenRouter', 'openrouter', 'anthropic/claude-sonnet-4.6', {}, ['x-session-id'], ['prompt_cache_key']],
  ['OpenRouter, from the catalogue', 'openrouter', 'z-ai/glm-5.4', FROM_CATALOGUE, ['x-session-id'], ['prompt_cache_key']],
  ['Claude on OpenRouter, from the catalogue', 'openrouter', 'anthropic/claude-sonnet-4.6', FROM_CATALOGUE, ['x-session-id'], ['prompt_cache_key']],
  ['OpenAI', 'openai', 'gpt-5.4-nano', {}, ['prompt_cache_key', 'session-id', 'x-client-request-id'], []],
  ['Anthropic', 'anthropic', 'claude-sonnet-4-6', {}, [], []],
  ['Google', 'google', 'gemini-2.5-flash', {}, [], []],
  ['Mistral', 'mistral', 'mistral-large-latest', {}, ['prompt_cache_key', 'x-affinity'], []],
  ['a generic chat endpoint', 'openai-completions', 'lab-model', {}, [], ['prompt_cache_key']],
  ['a generic Responses endpoint', 'openai-responses', 'lab-model', {}, ['prompt_cache_key', 'session-id', 'x-client-request-id'], []],
];

describe('session affinity on the provider wire', () => {
  const wire = useProviderWire();

  function clientFor(
    provider: string,
    model: string,
    settings: Partial<SubstrateConfig>,
    promptCaching: ModelRegistryPromptCachingPolicy | undefined,
    card: Pick<ModelRegistryEntry, 'capabilities' | 'tuning'> = {},
  ): LLMClient {
    const apiKind = GENERIC.find(api => api === provider);
    const base = openRouterWireConfig(wire.dataDir, [{
      id: 'slot',
      rank: 10,
      identity: { provider, model, source: { type: provider } },
      purposes: [{ purpose: 'chat', primary: true }, { purpose: 'reasoning', primary: true }],
      capabilities: { maxOutputTokens: 8192, contextWindow: 200_000, ...card.capabilities },
      tuning: card.tuning,
      ...(apiKind ? { apiKind } : {}),
    }]);
    const config: SubstrateConfig = {
      ...base,
      modelRegistry: { ...base.modelRegistry!, ...(promptCaching ? { promptCaching } : {}) },
      providerRegistry: {
        schemaVersion: 1,
        providers: [
          ...(['anthropic', 'google', 'mistral', 'openai'] as const).map(type => ({
            id: type, type, enabled: true, apiKeyRef: base.openRouterApiKeyRef,
          })),
          ...GENERIC.map(id => ({
            id,
            type: 'generic_openai' as const,
            enabled: true,
            apiBaseUrl: 'http://lab.example.test/v1',
            apiKeyRef: base.openRouterApiKeyRef,
          })),
        ],
      },
      ...settings,
    };
    return new LLMClient(config, { runtime: new PiProviderRuntime(undefined, config) });
  }

  describe.each<[string, ModelRegistryPromptCachingPolicy | undefined, Pick<ModelRegistryEntry, 'capabilities' | 'tuning'>]>([
    ['the registry policy', { enabled: true, retention: 'short' }, {}],
    ['the registry policy with long retention', { enabled: true, retention: 'long' }, {}],
    ['the registry policy per request', { enabled: true, scope: 'request' }, {}],
    ['a card\'s own strategy', undefined, {
      capabilities: { supportsPromptCaching: true, promptCacheStrategy: 'openai_responses' },
      tuning: { promptCacheRetention: 'long' },
    }],
  ])('engaged by %s', (_policyName, policy, card) => {
    const long = (policy?.retention ?? card.tuning?.promptCacheRetention) === 'long';

    it.each(ROUTES)('%s gets our hash and no id behind it', async (_name, provider, model, settings, carriers, longCarriers) => {
      // Only the request matters, and this answer is the same in every provider's format.
      wire.reply = () => new Response('{}', { status: 400 });
      const client = clientFor(provider, model, settings, policy, card);
      const context: LLMContext = { systemPrompt: 'System', messages: [{ role: 'user', content: 'hello' }] };
      await expect(client.complete(context, 'reasoning', { correlation: CORRELATION })).rejects.toThrow();
      await expect(client.stream({ ...context, correlation: CORRELATION as CorrelationMetadata })).rejects.toThrow();

      expect(wire.requests).toHaveLength(2);
      for (const request of wire.requests) {
        const sent = [...Object.entries(request.headers), ...Object.entries(request.body)];
        expect(Object.fromEntries(sent.filter(([, value]) => JSON.stringify(value).includes('psfnpc-'))))
          .toEqual(Object.fromEntries([...carriers, ...(long ? longCarriers : [])].map(field => [field, HASH])));
        expect(JSON.stringify(request)).not.toContain('raw-');
      }
    });
  });

  it('sends Anthropic the whole conversation every time and leaves none of it there', async () => {
    const event = (type: string, data: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    wire.reply = () => new Response([
      event('message_start', { message: { id: 'msg-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 3, output_tokens: 1 } } }),
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hi' } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
      event('message_stop'),
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
    const client = clientFor('anthropic', 'claude-sonnet-4-6', {}, { enabled: true });
    const first: LLMContext['messages'] = [{ role: 'user', content: 'hello' }];
    const second: LLMContext['messages'] = [...first, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }];
    for (const messages of [first, second]) {
      await client.complete({ systemPrompt: 'System', messages }, 'reasoning', { correlation: CORRELATION });
    }

    const cached = (text: string) => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
    const body = { model: 'claude-sonnet-4-6', max_tokens: 8192, stream: true, thinking: { type: 'disabled' }, system: cached('System') };
    expect(wire.requests.map(request => request.body)).toEqual([
      { ...body, messages: [{ role: 'user', content: cached('hello') }] },
      {
        ...body,
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
          { role: 'user', content: cached('more') },
        ],
      },
    ]);
  });
});
