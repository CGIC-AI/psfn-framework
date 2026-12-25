import { describe, expect, it } from 'vitest';
import { getModelType } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { LLMClient } from './client.js';
import { resolveRegisteredModel, switchesReasoningOff } from './models.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';

/** Every id of the catalogue with the operations it is listed for: chat, image, classifier. */
function listedOperations(): { provider: string; id: string; types: string[] }[] {
  const models = builtinModels();
  return models.getProviders().flatMap(({ id: provider }) => {
    const byId = new Map<string, string[]>();
    for (const model of models.getAllModels(provider)) {
      byId.set(model.id, [...(byId.get(model.id) ?? []), getModelType(model)]);
    }
    return [...byId].map(([id, types]) => ({ provider, id, types }));
  });
}

/** The ways a request tells its model not to reason. */
const OFF_CONTROLS = [
  { reasoning: { effort: 'none' } },
  { reasoning: { enabled: false } },
  { reasoning_effort: 'none' },
  { reasoningEffort: 'none' },
  { enable_thinking: false },
  { thinking: { type: 'disabled' } },
  { config: expect.objectContaining({ thinkingConfig: { thinkingBudget: 0 } }) },
].map(control => expect.objectContaining(control));

describe('the chat entry of a catalogue id', () => {
  const wire = useProviderWire();
  const listed = listedOperations();
  const repeated = listed.filter(({ types }) => types.length > 1);

  it('is the only one of its kind, also where the id is listed for other operations', () => {
    expect(repeated).toContainEqual({
      provider: 'openrouter', id: 'openrouter/auto', types: expect.arrayContaining(['chat', 'image']),
    });
    expect(repeated.filter(({ types }) => types.filter(type => type === 'chat').length !== 1)).toEqual([]);
  });

  it('is what a lookup finds, and an id without one is unknown', () => {
    const runtime = new PiProviderRuntime();
    const found = listed.map(({ provider, id, types }) => {
      const model = resolveRegisteredModel(runtime, provider, id);
      return { provider, id, types, found: model && getModelType(model) };
    });

    expect(found.some(({ types }) => !types.includes('chat'))).toBe(true);
    expect(found.filter(entry => entry.found !== (entry.types.includes('chat') ? 'chat' : null))).toEqual([]);
  });

  // The catalogue lists Claude there for Anthropic's format.
  it('is called through chat completions for every model on OpenRouter', () => {
    const runtime = new PiProviderRuntime();
    const routes = runtime.getModels('openrouter').map(({ id }) => {
      const { api, baseUrl } = resolveRegisteredModel(runtime, 'openrouter', id)!;
      return `${api} ${baseUrl}`;
    });

    expect([...new Set(routes)]).toEqual(['openai-completions https://openrouter.ai/api/v1']);
  });

  // A short answer gets a short output limit where we say so. Were it not true, reasoning would use that up.
  it('has its reasoning switched off where we say so', async () => {
    const runtime = new PiProviderRuntime();
    const agreed = new Set<string>();
    const saidOnly: string[] = [];
    const sentOnly: string[] = [];
    for (const provider of runtime.getProviders()) {
      for (const { id } of runtime.getModels(provider)) {
        const model = resolveRegisteredModel(runtime, provider, id)!;
        if (!model.reasoning) continue;
        let body: unknown;
        await runtime.complete(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, {
          apiKey: 'sk-test',
          onPayload: (payload) => {
            body = payload;
            throw new Error('read, not sent');
          },
        });
        if (!body) continue; // The provider needs account settings this test does not have.
        // `off: null` lists a model that reasons whatever it is told.
        const sent = model.thinkingLevelMap?.off !== null
          && OFF_CONTROLS.some(control => control.asymmetricMatch(body));
        const said = switchesReasoningOff(model);
        if (said && sent) agreed.add(provider);
        else if (said) saidOnly.push(`${provider} ${id}`);
        else if (sent) sentOnly.push(provider);
      }
    }

    expect(saidOnly).toEqual([]);
    // The providers.json types besides generic_openai. Not knowing it elsewhere only costs a longer limit.
    const configurable = ['anthropic', 'google', 'mistral', 'openai', 'openrouter'];
    expect([...agreed]).toEqual(expect.arrayContaining(configurable));
    expect(sentOnly.filter(provider => configurable.includes(provider))).toEqual([]);
  });

  it.each([
    ...repeated.filter(({ provider }) => provider === 'openrouter'),
    { id: 'anthropic/claude-sonnet-4.6' },
  ])('$id is sent as a chat call', async ({ id }) => {
    const config = {
      ...openRouterWireConfig(wire.dataDir, [{
        id: 'slot',
        rank: 10,
        identity: { provider: 'openrouter', model: id, source: { type: 'openrouter' } },
        purposes: [{ purpose: 'chat', primary: true }, { purpose: 'reasoning', primary: true }],
        capabilities: { maxOutputTokens: 8192, contextWindow: 32_000 },
      }]),
      openRouterApiBaseUrl: undefined,
    };
    await new LLMClient(config, { runtime: new PiProviderRuntime(undefined, config) })
      .complete({ systemPrompt: 'System', messages: [{ role: 'user', content: 'hello' }] }, 'reasoning');

    expect(wire.requests).toEqual([expect.objectContaining({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      body: expect.objectContaining({ model: id, messages: expect.any(Array) }),
    })]);
  });
});
