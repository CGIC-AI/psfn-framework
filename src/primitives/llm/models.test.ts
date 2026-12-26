import { describe, it, expect } from 'vitest';
import {
  createOpenAICompatibleEndpointModel,
  resolveRegisteredModel,
  resolveSystemRoleCapabilityMetadata,
} from './models.js';
import { normalizeContent } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';

describe('createOpenAICompatibleEndpointModel', () => {
  it('creates a model with correct baseUrl and api type', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'z-ai/glm-5',
      provider: 'shared-router',
      maxTokens: 8192,
    });

    expect(model.id).toBe('z-ai/glm-5');
    expect(model.api).toBe('openai-completions');
    expect(model.baseUrl).toBe('http://localhost:4000/v1');
    expect(model.provider).toBe('shared-router');
  });

  it('sets compat flags for OpenAI-compatible endpoints', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'test-model',
      provider: 'shared-router',
      maxTokens: 8192,
    });

    expect(model.compat).toBeDefined();
    expect(model.compat!.supportsStore).toBe(false);
    expect(model.compat!.maxTokensField).toBe('max_tokens');
  });

  it('uses provided maxTokens and contextWindow', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'test-model',
      provider: 'shared-router',
      maxTokens: 8192,
      contextWindow: 200_000,
    });

    expect(model.maxTokens).toBe(8192);
    expect(model.contextWindow).toBe(200_000);
  });

  it('defaults contextWindow to 128k and carries the resolved maxTokens', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'unknown-model',
      provider: 'shared-router',
      maxTokens: 8192,
    });

    expect(model.contextWindow).toBe(128_000);
    expect(model.maxTokens).toBe(8192);
  });

  it('uses caller-provided token and context values', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'z-ai/glm-5',
      provider: 'shared-router',
      maxTokens: 16_384,
      contextWindow: 128_000,
    });

    expect(model.id).toBe('z-ai/glm-5');
    expect(model.maxTokens).toBe(16_384);
    expect(model.contextWindow).toBe(128_000);
  });

  it('retains generic defaults when caller omits explicit routing metadata', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'some/new-model',
      provider: 'shared-router',
      maxTokens: 8192,
    });

    expect(model.id).toBe('some/new-model');
    expect(model.api).toBe('openai-completions');
    expect(model.contextWindow).toBe(128_000);
    expect(model.maxTokens).toBe(8192);
  });

  it('can preserve routed vision capability when the registry marks the model as vision-capable', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'http://localhost:4000/v1',
      modelId: 'openrouter/google/gemini-3-flash-preview',
      provider: 'shared-router',
      maxTokens: 16_384,
      contextWindow: 1_048_576,
      supportsVision: true,
    });

    expect(model.input).toEqual(['text', 'image']);
  });

  it('uses OpenRouter reasoning controls for an OpenRouter-namespaced routed model', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'https://router.example.test/v1',
      modelId: 'openrouter/z-ai/glm-4.5v',
      provider: 'shared-router',
      maxTokens: 8192,
      reasoning: true,
      supportsVision: true,
    });

    expect(model.compat?.thinkingFormat).toBe('openrouter');
  });

  it('enables streamed tool arguments on a direct Z.AI endpoint', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'https://api.z.ai/api/paas/v4',
      modelId: 'zai-code/zai/glm-5.2',
      provider: 'vega-testing',
      maxTokens: 8192,
    });

    expect((model.compat as { zaiToolStream?: boolean } | undefined)?.zaiToolStream).toBe(true);
  });

  it('does not send the Z.AI tool-stream extension through generic routers', () => {
    const model = createOpenAICompatibleEndpointModel({
      baseUrl: 'https://router.example.test/v1',
      modelId: 'z-ai/glm-5.2',
      provider: 'shared-router',
      maxTokens: 8192,
    });

    expect((model.compat as { zaiToolStream?: boolean } | undefined)?.zaiToolStream).toBeUndefined();
  });
});

describe('an assistant message without text, at Z.AI itself', () => {
  const runtime = new PiProviderRuntime();
  const catalogued = (provider: string, id: string) => runtime.getModels(provider).find(model => model.id === id)!;

  it('is sent as a string to a catalogue model, whose other settings stay', () => {
    const listed = catalogued('zai', 'glm-5.4');
    expect(listed.compat).toMatchObject({ thinkingFormat: 'zai', zaiToolStream: true });
    expect(resolveRegisteredModel(runtime, 'zai', 'glm-5.4')).toEqual({
      ...listed,
      compat: { ...listed.compat, requiresNonNullAssistantContent: true },
    });
    expect(catalogued('zai', 'glm-5.4').compat).not.toHaveProperty('requiresNonNullAssistantContent');
  });

  it.each([
    ['https://api.z.ai/api/coding/paas/v4', true],
    ['https://router.example.test/v1', undefined],
  ])('is sent as a string to an operator\'s endpoint only if it is Z.AI: %s', (baseUrl, expected) => {
    const { compat } = createOpenAICompatibleEndpointModel({
      baseUrl, modelId: 'glm-5.4', provider: 'shared', maxTokens: 8192, reasoning: true,
    });
    expect(compat?.requiresNonNullAssistantContent).toBe(expected);
    expect(compat?.zaiToolStream).toBe(expected);
  });

  it('leaves GLM on OpenRouter as the catalogue lists it', () => {
    expect(resolveRegisteredModel(runtime, 'openrouter', 'z-ai/glm-5.4')).toBe(catalogued('openrouter', 'z-ai/glm-5.4'));
  });
});

describe('resolveSystemRoleCapabilityMetadata', () => {
  it.each(['openai-completions', 'openai-responses'] as const)(
    'gives a reasoning model the developer role on OpenAI\'s own %s endpoint only',
    (api) => {
      const at = (provider: string, baseUrl: string, reasoning = true) => resolveSystemRoleCapabilityMetadata(
        createOpenAICompatibleEndpointModel({
          baseUrl, provider, api, reasoning, modelId: 'test-model', maxTokens: 8192,
        }),
      );

      expect(at('shared-router', 'https://api.openai.com/v1')).toEqual({
        transport: 'openai_developer',
        supportsSystemRole: true,
        supportsDeveloperRole: true,
        usesOutOfBandSystemPrompt: false,
      });
      expect(at('shared-router', 'https://api.openai.com/v1', false).transport).toBe('openai_system');
      expect(at('shared-router', 'http://localhost:4000/v1')).toEqual({
        transport: 'openai_system',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: false,
      });
      expect(at('openrouter', 'https://openrouter.ai/api/v1').transport).toBe('openai_system');
    },
  );

  it('keeps Moonshot and Cloudflare OpenAI-compatible endpoints off the developer role', () => {
    const endpoints = [
      {
        provider: 'moonshotai',
        baseUrl: 'https://api.moonshot.ai/v1',
      },
      {
        provider: 'kimi-code',
        baseUrl: 'https://api.kimi.com/coding/v1',
      },
      {
        provider: 'cloudflare-ai-gateway',
        baseUrl: 'https://gateway.ai.cloudflare.com/v1/account/gateway/compat',
      },
      {
        provider: 'cloudflare-workers-ai',
        baseUrl: 'https://api.cloudflare.com/client/v4/accounts/account/ai/v1',
      },
    ];

    for (const endpoint of endpoints) {
      const model = createOpenAICompatibleEndpointModel({
        baseUrl: endpoint.baseUrl,
        modelId: 'test-model',
        provider: endpoint.provider,
        maxTokens: 8192,
        reasoning: true,
      });

      // pi-ai reads this flag while constructing the real OpenAI wire body:
      // without it the Responses API gets the developer role on every endpoint.
      expect(model.compat?.supportsDeveloperRole).toBe(false);
      expect(resolveSystemRoleCapabilityMetadata(model)).toEqual({
        transport: 'openai_system',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: false,
      });
    }
  });
});

describe('normalizeContent', () => {
  it('returns plain text unchanged', () => {
    expect(normalizeContent('Hello world')).toBe('Hello world');
    expect(normalizeContent('*waves tail* Hi!')).toBe('*waves tail* Hi!');
  });

  it('unwraps single-quote content block format', () => {
    const wrapped = "[{'type': 'text', 'text': '*Cat ears perk up* Hello there!'}]";
    expect(normalizeContent(wrapped)).toBe('*Cat ears perk up* Hello there!');
  });

  it('unwraps double-quote content block format', () => {
    const wrapped = '[{"type": "text", "text": "Hello world"}]';
    expect(normalizeContent(wrapped)).toBe('Hello world');
  });

  it('handles escaped quotes in single-quote format', () => {
    const wrapped = "[{'type': 'text', 'text': 'She said \\'hello\\' back'}]";
    expect(normalizeContent(wrapped)).toBe("She said 'hello' back");
  });

  it('handles escaped backslashes', () => {
    const wrapped = "[{'type': 'text', 'text': 'path: C:\\\\Users\\\\Morgan'}]";
    expect(normalizeContent(wrapped)).toBe('path: C:\\Users\\Morgan');
  });

  it('unwraps double-nested content blocks', () => {
    const inner = "[{\\'type\\': \\'text\\', \\'text\\': \\'actual text\\'}]";
    const outer = `[{'type': 'text', 'text': '${inner}'}]`;
    expect(normalizeContent(outer)).toBe('actual text');
  });

  it('handles trailing garbage after content block', () => {
    // LLM sometimes outputs extra fields after the text block
    const wrapped = "[{'type': 'text', 'text': 'Hello world'}, 'type': 'text'}";
    expect(normalizeContent(wrapped)).toBe('Hello world');
  });

  it('handles trailing dict in content block array', () => {
    const wrapped = "[{'type': 'text', 'text': 'actual text'}], 'type': 'text'}";
    expect(normalizeContent(wrapped)).toBe('actual text');
  });

  it('preserves content that merely starts with bracket', () => {
    expect(normalizeContent('[some array]')).toBe('[some array]');
    expect(normalizeContent('[{partial')).toBe('[{partial');
  });

  it('handles empty content', () => {
    expect(normalizeContent('')).toBe('');
  });

  it('handles newlines in double-quote format', () => {
    const wrapped = '[{"type": "text", "text": "line1\\nline2"}]';
    expect(normalizeContent(wrapped)).toBe('line1\nline2');
  });
});
