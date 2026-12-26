import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import type { AssistantMessage, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { PiProviderRuntime, type ProviderRuntime } from '../../../primitives/llm/provider-runtime.js';
import { LLMRequestCapability } from '../../../primitives/llm/client-request-capability.js';
import {
  chatCompletionStream,
  openRouterWireConfig,
  useProviderWire,
} from '../../../primitives/llm/provider-wire.test-fixtures.js';
import { normalizeCanonicalModelRegistry } from '../../../system/settings/schema-model-registry.js';
import { resolveIntakeScreenerModels } from './screener-model-selection.js';
import {
  callValidatedToolLessJsonScreener,
  classifyScreenerProviderFailure,
  isScreenerTimeout,
  screenerProviderRejection,
  type ScreenerBackend,
} from './screener-transport.js';

function model(provider: string, id: string): Model<'openai-completions'> {
  return fromAny({ provider, id, api: 'openai-completions', baseUrl: 'https://router.example.test/v1' });
}

function assistant(provider: string, id: string, text: string): AssistantMessage {
  return fromAny({
    role: 'assistant',
    provider,
    model: id,
    api: 'openai-completions',
    content: [{ type: 'text', text }],
    stopReason: 'stop',
  });
}

describe('pi-ai intake screener transport', () => {
  it('dispatches a tool-less multimodal JSON call through the selected pi-ai provider', async () => {
    const selected = model('shared-router', 'vision/model');
    let capturedPayload: Record<string, unknown> | undefined;
    let capturedOptions: SimpleStreamOptions | undefined;
    let capturedContext: unknown;
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: (provider: string) => provider === 'shared-router' ? 'vault-key' : undefined,
      complete: async (
        _model: Model<'openai-completions'>,
        context: { tools?: unknown },
        options?: SimpleStreamOptions,
      ) => {
        expect(context.tools).toBeUndefined();
        capturedContext = context;
        capturedOptions = options;
        capturedPayload = fromAny(await options?.onPayload?.({
          model: selected.id,
          messages: [
            { role: 'system', content: 'classifier' },
            { role: 'user', content: 'placeholder' },
          ],
        }, selected));
        return assistant('shared-router', selected.id, '{"safe":true}');
      },
    });
    const backend: ScreenerBackend = {
      runtime,
      requestCapability: new LLMRequestCapability(fromAny({}), runtime),
    };
    const selectedRoute = fromAny({
      provider: 'shared-router',
      model: selected.id,
      maxTokens: 500,
    });

    const result = await callValidatedToolLessJsonScreener({
      backend,
      model: selectedRoute,
      timeoutMs: 5_000,
      maxOutputTokens: 200,
      systemPrompt: 'classifier',
      userMessage: [
        { type: 'text', text: 'inspect image' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      ],
      screenerName: 'test screener',
      makeError: message => new Error(message),
      validateContent: content => JSON.parse(content) as { safe: boolean },
      isValidationError: () => false,
    });

    expect(result).toEqual({ safe: true });
    expect(capturedOptions).toMatchObject({
      apiKey: 'vault-key',
      maxRetries: 0,
      maxTokens: 200,
      temperature: 0,
    });
    expect(capturedPayload).toMatchObject({
      response_format: { type: 'json_object' },
    });
    expect(capturedContext).toMatchObject({
      systemPrompt: 'classifier',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'inspect image' },
          { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
        ],
      }],
    });
    expect(capturedPayload).not.toHaveProperty('tools');
    expect(capturedPayload).not.toHaveProperty('tool_choice');
    expect(capturedPayload).not.toHaveProperty('functions');
  });

  it('resolves each wire model through its own provider and fails closed without vault auth', async () => {
    const models = [model('router-a', 'model/a'), model('router-b', 'model/b')];
    const calledProviders: string[] = [];
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => models.filter(candidate => candidate.provider === provider),
      resolveProviderApiKey: (provider: string) => provider === 'router-a' ? 'key-a' : undefined,
      complete: async (selected: Model<'openai-completions'>) => {
        calledProviders.push(selected.provider);
        return assistant(selected.provider, selected.id, '{}');
      },
    });
    const backend: ScreenerBackend = {
      runtime,
      requestCapability: new LLMRequestCapability(fromAny({}), runtime),
    };
    const input = (provider: string, wireModel: string) => ({
      backend,
      model: fromAny({ provider, model: wireModel, maxTokens: 500 }),
      timeoutMs: 5_000,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'test screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
    });

    await expect(callValidatedToolLessJsonScreener(input('router-a', 'model/a'))).resolves.toEqual({});
    await expect(callValidatedToolLessJsonScreener(input('router-b', 'model/b')))
      .rejects.toThrow(/router-b.*no gateway-resolved credential/i);
    expect(calledProviders).toEqual(['router-a']);
  });
});


// ── Sampling-constraint and provider-rejection contract (psfn-framework-mlhn3) ──

function errorAssistant(provider: string, id: string, errorMessage: string): AssistantMessage {
  return fromAny({
    role: 'assistant',
    provider,
    model: id,
    api: 'openai-completions',
    content: [],
    stopReason: 'error',
    errorMessage,
  });
}

describe('screener sampling constraints from the model card', () => {
  async function capture(candidate: Record<string, unknown>): Promise<SimpleStreamOptions> {
    const selected = model('shared-router', 'card/model');
    let capturedOptions: SimpleStreamOptions | undefined;
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async (
        _model: Model<'openai-completions'>,
        _context: unknown,
        options?: SimpleStreamOptions,
      ) => {
        capturedOptions = options;
        return assistant('shared-router', selected.id, '{}');
      },
    });
    await callValidatedToolLessJsonScreener({
      backend: {
        runtime,
        requestCapability: new LLMRequestCapability(fromAny({}), runtime),
      },
      model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500, ...candidate }),
      timeoutMs: 5_000,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'test screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
    });
    if (!capturedOptions) throw new Error('screener did not dispatch');
    return capturedOptions;
  }

  it('pins temperature 0 for a card that declares no sampling constraint', async () => {
    expect(await capture({})).toMatchObject({ temperature: 0 });
  });

  it('OMITS temperature entirely for a card whose provider fixes it', async () => {
    const options = await capture({ rejectsTemperature: true });
    // Not "temperature: 1" — omission is the only portable way to accept the
    // provider's fixed value, and the rejecting provider 4xxs on the key itself.
    expect(options).not.toHaveProperty('temperature');
  });

  it('does not let a rejecting card\'s own tuning temperature leak back in', async () => {
    const options = await capture({ rejectsTemperature: true, temperature: 0.7 });
    expect(options).not.toHaveProperty('temperature');
  });

  it('keeps pinning 0 when the card explicitly declares it accepts temperature', async () => {
    expect(await capture({ rejectsTemperature: false, temperature: 0.7 }))
      .toMatchObject({ temperature: 0 });
  });
});

describe('the seeded screener models on the provider wire', () => {
  const wire = useProviderWire();

  // Both have 30 seconds, L3 also 4,096 tokens, for thinking and answer together. A model left at its own
  // default can miss that: L2 then fails closed, and L3 leaves the verdict to L2's model.
  it('asks DeepSeek not to think, and GLM 5.4, which cannot stop, for its lowest level', async () => {
    const seed = normalizeCanonicalModelRegistry(JSON.parse(readFileSync('config/models.seed.json', 'utf8')));
    const config = openRouterWireConfig(wire.dataDir, seed.models);
    const runtime = new PiProviderRuntime(undefined, config);
    const { l2, l3 } = resolveIntakeScreenerModels(config, { l3DualModel: false, visionEnabled: true });
    wire.reply = () => chatCompletionStream([{ role: 'assistant', content: '{}' }]);

    for (const candidate of [l2, l3[0]!]) {
      await callValidatedToolLessJsonScreener({
        backend: { runtime, requestCapability: new LLMRequestCapability(config, runtime) },
        model: candidate,
        timeoutMs: 5_000,
        systemPrompt: 'classifier',
        userMessage: 'untrusted input',
        screenerName: 'test screener',
        makeError: (message: string) => new Error(message),
        validateContent: (content: string) => JSON.parse(content) as object,
        isValidationError: () => false,
      });
    }

    expect(wire.requests.map(({ body }) => ({ model: body.model, reasoning: body.reasoning }))).toEqual([
      { model: 'deepseek/deepseek-v4.1-flash-1214', reasoning: { effort: 'none' } },
      { model: 'z-ai/glm-5.4', reasoning: { effort: 'low' } },
    ]);
  });
});

describe('screener provider failure classification', () => {
  it('classifies a leading 4xx parameter rejection as a configuration problem', () => {
    expect(classifyScreenerProviderFailure(
      '400: {"message":"invalid temperature: only 1 is allowed for this model"}',
    )).toEqual({ httpStatus: 400 });
    expect(classifyScreenerProviderFailure('422 Unprocessable Entity'))
      .toEqual({ httpStatus: 422 });
    expect(classifyScreenerProviderFailure('401: {"message":"bad key"}'))
      .toEqual({ httpStatus: 401 });
  });

  it('treats timeouts, rate limits, and provider faults as transient', () => {
    expect(classifyScreenerProviderFailure('408: request timeout')).toBeUndefined();
    expect(classifyScreenerProviderFailure('429: rate limited')).toBeUndefined();
    expect(classifyScreenerProviderFailure('503: upstream unavailable')).toBeUndefined();
  });

  it('does not read a status out of the middle of a provider body', () => {
    expect(classifyScreenerProviderFailure('connection reset (400 tokens seen)')).toBeUndefined();
    expect(classifyScreenerProviderFailure('socket hang up')).toBeUndefined();
    expect(classifyScreenerProviderFailure('')).toBeUndefined();
  });
});

describe('screener provider rejection marking', () => {
  async function failWith(errorMessage: string): Promise<unknown> {
    const selected = model('shared-router', 'card/model');
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => errorAssistant('shared-router', selected.id, errorMessage),
    });
    try {
      await callValidatedToolLessJsonScreener({
        backend: {
          runtime,
          requestCapability: new LLMRequestCapability(fromAny({}), runtime),
        },
        model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500 }),
        timeoutMs: 5_000,
        systemPrompt: 'classifier',
        userMessage: 'untrusted input',
        screenerName: 'L2 screener',
        makeError: (message: string) => new Error(message),
        validateContent: (content: string) => JSON.parse(content) as object,
        isValidationError: () => false,
      });
    } catch (error) {
      return error;
    }
    throw new Error('screener call unexpectedly succeeded');
  }

  it('marks a 4xx parameter rejection on the error the caller receives', async () => {
    const error = await failWith(
      '400: {"message":"invalid temperature: only 1 is allowed for this model"}',
    );
    expect(screenerProviderRejection(error)).toEqual({ httpStatus: 400 });
  });

  it('leaves a provider fault unmarked so weather never raises a condition', async () => {
    expect(screenerProviderRejection(await failWith('503: upstream unavailable'))).toBeUndefined();
  });

  it('marks a transport-layer 4xx thrown out of the provider call', async () => {
    const selected = model('shared-router', 'card/model');
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => {
        throw new Error('400 invalid temperature: only 1 is allowed for this model');
      },
    });
    let caught: unknown;
    try {
      await callValidatedToolLessJsonScreener({
        backend: {
          runtime,
          requestCapability: new LLMRequestCapability(fromAny({}), runtime),
        },
        model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500 }),
        timeoutMs: 5_000,
        systemPrompt: 'classifier',
        userMessage: 'untrusted input',
        screenerName: 'L2 screener',
        makeError: (message: string) => new Error(message),
        validateContent: (content: string) => JSON.parse(content) as object,
        isValidationError: () => false,
      });
    } catch (error) {
      caught = error;
    }
    expect(screenerProviderRejection(caught)).toEqual({ httpStatus: 400 });
  });
});


describe('screener deadline classification (q8l79)', () => {
  it('reports a resolved aborted provider message as the screener timeout', async () => {
    const selected = model('shared-router', 'slow/reasoner');
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => fromAny<AssistantMessage>({
        role: 'assistant',
        provider: 'shared-router',
        model: selected.id,
        api: 'openai-completions',
        content: [],
        stopReason: 'aborted',
        errorMessage: 'Request was aborted',
      }),
    });
    const failure = await callValidatedToolLessJsonScreener({
      backend: { runtime, requestCapability: new LLMRequestCapability(fromAny({}), runtime) },
      model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500 }),
      timeoutMs: 30_000,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'L2 screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
    }).then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('L2 screener call timed out after 30000ms');
    expect(isScreenerTimeout(failure)).toBe(true);
    expect(screenerProviderRejection(failure)).toBeUndefined();
  });

  it('does not mark a provider error as a timeout', async () => {
    const selected = model('shared-router', 'card/model');
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => errorAssistant('shared-router', selected.id, '503 upstream unavailable'),
    });
    const failure = await callValidatedToolLessJsonScreener({
      backend: { runtime, requestCapability: new LLMRequestCapability(fromAny({}), runtime) },
      model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500 }),
      timeoutMs: 30_000,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'L2 screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
    }).then(() => null, (error: unknown) => error);

    expect(isScreenerTimeout(failure)).toBe(false);
  });
});


describe('screener per-dispatch usage report (1fyyi)', () => {
  it('reports provider token usage for a successful dispatch', async () => {
    const selected = model('shared-router', 'card/model');
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => fromAny<AssistantMessage>({
        ...assistant('shared-router', selected.id, '{"ok":true}'),
        usage: { input: 1200, output: 80, cacheRead: 30, cacheWrite: 0, totalTokens: 1310, cost: {} },
      }),
    });
    const attempts: unknown[] = [];
    await callValidatedToolLessJsonScreener({
      backend: { runtime, requestCapability: new LLMRequestCapability(fromAny({}), runtime) },
      model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 500 }),
      timeoutMs: 30_000,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'L2 screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
      onAttempt: attempt => attempts.push(attempt),
    });
    expect(attempts).toMatchObject([{
      status: 'success', inputTokens: 1200, outputTokens: 80, cacheReadTokens: 30, cacheWriteTokens: 0,
    }]);
  });
});


describe('screener completion cap exhausted by reasoning (L3 GLM)', () => {
  it('names the owner-file cap and does not repeat the request', async () => {
    const selected = model('shared-router', 'reasoning/model');
    let calls = 0;
    const runtime = fromAny<ProviderRuntime>({
      getModels: (provider: string) => provider === 'shared-router' ? [selected] : [],
      resolveProviderApiKey: () => 'vault-key',
      complete: async () => {
        calls += 1;
        return fromAny<AssistantMessage>({
          role: 'assistant',
          provider: 'shared-router',
          model: selected.id,
          api: 'openai-completions',
          content: [{ type: 'thinking', thinking: 'long deliberation' }],
          stopReason: 'length',
          usage: { input: 900, output: 1200, cacheRead: 0, cacheWrite: 0, totalTokens: 2100, cost: {} },
        });
      },
    });
    await expect(callValidatedToolLessJsonScreener({
      backend: { runtime, requestCapability: new LLMRequestCapability(fromAny({}), runtime) },
      model: fromAny({ provider: 'shared-router', model: selected.id, maxTokens: 8192 }),
      timeoutMs: 30_000,
      maxOutputTokens: 1200,
      systemPrompt: 'classifier',
      userMessage: 'untrusted input',
      screenerName: 'L3 screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      // As in the L2/L3 callers: only caller-owned schema errors are repaired.
      isValidationError: () => false,
    })).rejects.toThrow(/completion cap of 1200 tokens was exhausted before any answer/);
    expect(calls).toBe(1);
  });
});

describe('screener worst-case input bound (2sm32)', () => {
  async function attemptFor(userMessage: Parameters<typeof callValidatedToolLessJsonScreener>[0]['userMessage']) {
    const attempts: Array<{ worstCaseTokens: { input: number; output: number } }> = [];
    await callValidatedToolLessJsonScreener({
      backend: {},
      model: fromAny({ provider: 'openrouter', model: 'vendor/vision-model', maxTokens: 4096, contextWindow: 65_536 }),
      timeoutMs: 5_000,
      maxOutputTokens: 1_600,
      systemPrompt: 'classifier',
      userMessage,
      testCompletion: async () => '{"ok":true}',
      screenerName: 'vision screener',
      makeError: (message: string) => new Error(message),
      validateContent: (content: string) => JSON.parse(content) as object,
      isValidationError: () => false,
      onAttempt: attempt => attempts.push(attempt),
    });
    return attempts[0]!;
  }

  it('caps an image request at the model context window instead of counting base64 bytes', async () => {
    const hugeImage = `data:image/png;base64,${'A'.repeat(3_500_000)}`;
    const attempt = await attemptFor([
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: hugeImage } },
    ]);
    expect(attempt.worstCaseTokens).toEqual({ input: 65_536, output: 1_600 });
  });

  it('keeps text bytes as the bound for a text-only request under the window', async () => {
    const attempt = await attemptFor('short untrusted text');
    expect(attempt.worstCaseTokens.input).toBe(
      Buffer.byteLength('classifier', 'utf8') + Buffer.byteLength('short untrusted text', 'utf8'),
    );
  });
});
