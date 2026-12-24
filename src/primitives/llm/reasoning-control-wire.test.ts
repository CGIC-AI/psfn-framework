import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  LLMContext,
  ModelRegistryCapabilityMetadata,
  ModelRegistryEntry,
} from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { normalizeCanonicalModelRegistry } from '../../system/settings/schema-model-registry.js';
import { LLMClient } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';
import { buildLLMWorkSpec, completeWithWorkSpec } from './work-spec.js';

/**
 * What the two seeded models are told about thinking, read from the whole request body. OpenRouter
 * lists GLM 5.4 as always thinking, at `max` unless told otherwise, so it is never sent `none`.
 * DeepSeek V4.1 flash thinks at `high` unless told otherwise and can be switched off.
 */
const GLM = 'z-ai/glm-5.4';
const DEEPSEEK = 'deepseek/deepseek-v4.1-flash-1214';

type Tuning = NonNullable<ModelRegistryEntry['tuning']>;

const CONTEXT: LLMContext = {
  systemPrompt: 'System',
  messages: [{ role: 'user', content: 'hello' }],
};

function slot(
  provider: string,
  model: string,
  tuning: Tuning,
  capabilities: ModelRegistryCapabilityMetadata = {},
): ModelRegistryEntry {
  return {
    id: 'slot',
    rank: 10,
    identity: { provider, model, source: { type: provider } },
    purposes: [{ purpose: 'chat', primary: true }, { purpose: 'reasoning', primary: true }],
    capabilities: { maxOutputTokens: 8192, contextWindow: 1_000_000, ...capabilities },
    tuning: { maxOutputTokens: 8192, ...tuning },
  };
}

function clientFor(config: SubstrateConfig): LLMClient {
  return new LLMClient(config, {
    runtime: new PiProviderRuntime(undefined, config),
    usageRecorder: { recordUsageEvent: async () => {} },
  });
}

describe('thinking control on the provider wire', () => {
  const wire = useProviderWire();

  function expectBody(model: string, rest: Record<string, unknown>): void {
    expect(wire.requests.map(request => request.body)).toEqual([{
      model,
      messages: [{ role: 'system', content: 'System' }, { role: 'user', content: 'hello' }],
      stream: true,
      stream_options: { include_usage: true },
      ...rest,
    }]);
  }

  describe('OpenRouter, as providers.json configures it', () => {
    const client = (model: string, tuning: Tuning, capabilities?: ModelRegistryCapabilityMetadata) => (
      clientFor(openRouterWireConfig(wire.dataDir, [slot('openrouter', model, tuning, capabilities)]))
    );
    const effortBody = (effort: string | undefined, maxTokens = 8192) => ({
      max_tokens: maxTokens,
      ...(effort === undefined ? {} : { reasoning: { effort } }),
    });

    const ASKS: [name: string, tuning: Tuning, glm: string | undefined, deepseek: string | undefined][] = [
      ['no thinking', { thinkingEnabled: false }, undefined, 'none'],
      ['nothing', {}, undefined, undefined],
      // Neither model takes minimal, medium or xhigh: the request moves up to the next level it takes.
      ['thinking without a level', { thinkingEnabled: true }, 'high', 'high'],
      ['minimal', { thinkingEffort: 'minimal' }, 'low', 'low'],
      ['low', { thinkingEffort: 'low' }, 'low', 'low'],
      ['medium', { thinkingEffort: 'medium' }, 'high', 'high'],
      ['high', { thinkingEffort: 'high' }, 'high', 'high'],
      ['xhigh', { thinkingEffort: 'xhigh' }, 'max', 'max'],
    ];

    it.each(ASKS)('GLM 5.4 asked for %s', async (_name, tuning, effort) => {
      await client(GLM, tuning).complete(CONTEXT, 'reasoning');
      expectBody(GLM, effortBody(effort));
    });

    it.each(ASKS)('DeepSeek V4.1 flash asked for %s', async (_name, tuning, _glm, effort) => {
      await client(DEEPSEEK, tuning).complete(CONTEXT, 'reasoning');
      expectBody(DEEPSEEK, effortBody(effort));
    });

    // A card that declares reasoning and names no effort asks for none.
    it.each([
      [GLM, {}, undefined],
      [GLM, { thinkingEnabled: false }, undefined],
      [DEEPSEEK, {}, 'none'],
      [DEEPSEEK, { thinkingEnabled: false }, 'none'],
    ] as const)('%s on a card that declares reasoning, tuned %j', async (model, tuning, effort) => {
      await client(model, tuning, { supportsReasoning: true }).complete(CONTEXT, 'reasoning');
      expectBody(model, effortBody(effort));
    });

    it('a card that says DeepSeek cannot reason sends no control', async () => {
      await client(DEEPSEEK, { thinkingEnabled: false }, { supportsReasoning: false }).complete(CONTEXT, 'reasoning');
      expectBody(DEEPSEEK, effortBody(undefined));
    });

    it('sends the same control when the turn is streamed', async () => {
      await client(GLM, { thinkingEffort: 'low' }).stream(CONTEXT);
      expectBody(GLM, effortBody('low'));
    });

    it('a fresh install (models.seed.json) without an effort: chat thinks at the default, background not', async () => {
      const seed = normalizeCanonicalModelRegistry(JSON.parse(readFileSync('config/models.seed.json', 'utf8')));
      const fresh = clientFor(openRouterWireConfig(wire.dataDir, seed.models));

      await fresh.stream(CONTEXT);
      expectBody(GLM, effortBody(undefined, 32_768));

      wire.requests.length = 0;
      await fresh.complete(CONTEXT, 'background');
      expectBody(DEEPSEEK, effortBody('none', 32_768));
    });
  });

  // Reached when a lane on another provider is pointed at an OpenRouter model by provider and id.
  it.each([
    [GLM, { thinkingEnabled: false }, undefined],
    [GLM, {}, undefined],
    [GLM, { thinkingEffort: 'medium' }, 'high'],
    [DEEPSEEK, { thinkingEnabled: false }, 'none'],
    [DEEPSEEK, {}, 'none'],
    [DEEPSEEK, { thinkingEffort: 'medium' }, 'high'],
  ] as const)('%s from the catalogue, tuned %j', async (model, tuning, effort) => {
    await clientFor({
      ...openRouterWireConfig(wire.dataDir, [slot('openrouter', model, tuning)]),
      openRouterApiBaseUrl: undefined,
    }).complete(CONTEXT, 'reasoning');
    expectBody(model, {
      max_completion_tokens: 8192,
      store: false,
      ...(effort === undefined ? {} : { reasoning: { effort } }),
    });
  });

  // Reasoning tokens come out of max_tokens before the answer does.
  describe('a work spec that caps its answer at 200 tokens', () => {
    const askShortly = async (config: SubstrateConfig): Promise<unknown> => {
      await completeWithWorkSpec(clientFor(config), CONTEXT, buildLLMWorkSpec({
        purpose: 'reasoning',
        durable: false,
        maxOutputTokens: 200,
        correlation: { callType: 'background', originType: 'background', originStage: 'answer-cap' },
      }));
      return wire.requests[0]!.body;
    };

    const ROUTED: [name: string, model: string, tuning: Tuning, declared: boolean | undefined, maxTokens: number][] = [
      ['DeepSeek at its default', DEEPSEEK, {}, undefined, 8192],
      ['DeepSeek at a requested effort', DEEPSEEK, { thinkingEffort: 'low' }, undefined, 8192],
      ['DeepSeek switched off', DEEPSEEK, { thinkingEnabled: false }, undefined, 200],
      ['DeepSeek on a card that declares reasoning and names no effort', DEEPSEEK, {}, true, 200],
      ['DeepSeek as models.seed.json ships it', DEEPSEEK, { thinkingEffort: 'none' }, true, 200],
      ['DeepSeek on a card that says it cannot reason', DEEPSEEK, {}, false, 200],
      ['GLM 5.4 at its default', GLM, {}, undefined, 8192],
      ['GLM 5.4, which cannot be switched off', GLM, { thinkingEnabled: false }, true, 8192],
      ['a model nobody describes', 'example/unlisted-model', {}, undefined, 200],
    ];

    it.each(ROUTED)('%s', async (_name, model, tuning, supportsReasoning, maxTokens) => {
      const card = slot('openrouter', model, tuning, supportsReasoning === undefined ? {} : { supportsReasoning });
      expect(await askShortly(openRouterWireConfig(wire.dataDir, [card]))).toMatchObject({ max_tokens: maxTokens });
    });

    it.each([
      [DEEPSEEK, 200],
      [GLM, 8192],
    ])('%s from the catalogue', async (model, maxTokens) => {
      expect(await askShortly({
        ...openRouterWireConfig(wire.dataDir, [slot('openrouter', model, {})]),
        openRouterApiBaseUrl: undefined,
      })).toMatchObject({ max_completion_tokens: maxTokens });
    });
  });

  it.each([
    [{ thinkingEnabled: false }, {}],
    [{}, {}],
    [{ thinkingEffort: 'low' }, { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'low' }],
  ] as const)('GLM 5.4 at Z.AI itself, tuned %j', async (tuning, control) => {
    const config = openRouterWireConfig(wire.dataDir, [slot('zai', 'glm-5.4', tuning)]);
    await clientFor({
      ...config,
      providerRegistry: {
        schemaVersion: 1,
        providers: [{
          id: 'zai',
          type: 'openai',
          enabled: true,
          apiBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
          apiKeyRef: config.openRouterApiKeyRef,
        }],
      },
    }).complete(CONTEXT, 'reasoning');
    expectBody('glm-5.4', { max_tokens: 8192, ...control });
  });
});
