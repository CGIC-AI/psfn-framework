import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextMessage, LLMContext, ModelRegistryBudgetPolicy } from '../../shared/contracts/runtime.js';
import type { ModelUsageEventInput } from '../../shared/telemetry/model-usage.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { scriptedEndpointRegistries } from '../../test-support/scripted-openai-endpoint.js';
import { LLMClient } from './client.js';
import { ModelBudgetExceededError } from './model-budget.js';
import type { ProviderRuntime } from './provider-runtime.js';
import { __test as tokenizer, countMessageTokens, TOKENS_PER_PICTURE } from './tokens.js';

vi.mock('./tokens.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./tokens.js')>();
  return { ...original, countMessageTokens: vi.fn(original.countMessageTokens) };
});

// Every input token costs a dollar and output is free, so a cost reads as a token count.
const RATES = { inputPer1MUsd: 1_000_000, outputPer1MUsd: 0, cacheReadPer1MUsd: 0, cacheWritePer1MUsd: 0 };
const PICTURE = { type: 'image' as const, data: 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(4_000), mimeType: 'image/png' };
const SYSTEM = 'You look after a small greenhouse.';
const QUESTION = 'Which of the two ferns on the left needs more water, and why does its neighbour not?';
/** What a request of SYSTEM and QUESTION counts, message framing included. */
const REQUEST_TOKENS = 39;
const USAGE = {
  input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Answer = 'finished' | 'aborted' | 'cut_off_after_text';

/** A provider that takes the request (its payload hook runs) and ends the way the test says. */
function providerRuntime(answer: Answer): ProviderRuntime {
  const content = [{ type: 'text' as const, text: 'The left one.' }];
  const abort = () => Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
  return fromPartial<ProviderRuntime>({
    getProviders: () => [],
    getModels: () => [],
    getAuth: async () => undefined,
    resolveProviderApiKey: () => 'test-key',
    async complete(model, _context, options) {
      await options?.onPayload?.({}, model);
      if (answer === 'aborted') throw abort();
      return fromPartial({
        content,
        model: 'scripted-model',
        usage: answer === 'finished' ? USAGE : { ...USAGE, input: 0, output: 0, totalTokens: 0 },
        stopReason: answer === 'finished' ? 'stop' : 'aborted',
      });
    },
    async *stream(model, _context, options) {
      await options?.onPayload?.({}, model);
      if (answer === 'aborted') throw abort();
      yield fromPartial({ type: 'text_delta', delta: 'The left one.' });
      if (answer === 'cut_off_after_text') throw abort();
      yield fromPartial({
        type: 'done',
        reason: 'stop',
        message: { content, model: 'scripted-model', usage: USAGE, stopReason: 'stop' },
      });
    },
  });
}

const cleanups: Array<() => void> = [];

function client(answer: Answer, budgetPolicy?: ModelRegistryBudgetPolicy) {
  const dataDir = mkdtempSync(join(tmpdir(), 'psfn-input-count-'));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const registries = scriptedEndpointRegistries({
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'PSFN_INPUT_COUNT_TEST_KEY',
    maxOutputTokens: 512,
    cost: RATES,
  });
  const booked: ModelUsageEventInput[] = [];
  const config = fromPartial<SubstrateConfig>({
    primaryModel: 'scripted-model',
    primaryProvider: 'scripted-endpoint',
    extractionModel: 'scripted-model',
    extractionProvider: 'scripted-endpoint',
    dataDir,
    primaryMaxTokens: 512,
    extractionMaxTokens: 512,
    defaultContextWindow: 200_000,
    retryMaxAttempts: 0,
    retryBaseDelayMs: 0,
    providerRegistry: registries.providerRegistry,
    modelRegistry: {
      schemaVersion: 1,
      models: [registries.model],
      ...(budgetPolicy ? { budgetPolicy } : {}),
    },
  });
  return {
    booked,
    llm: new LLMClient(config, {
      runtime: providerRuntime(answer),
      usageRecorder: { recordUsageEvent: async event => { booked.push(event); } },
      usageBudgetQuery: {
        getModelBudgetSpend: async () => ({
          dayKey: '2026-12-25',
          monthKey: '2026-12',
          dailyEstimatedCostUsd: 0,
          monthlyEstimatedCostUsd: 0,
          dailyUnknownCostAttempts: 0,
          monthlyUnknownCostAttempts: 0,
        }),
      },
    }),
  };
}

function request(content: ContextMessage['content']): LLMContext {
  return {
    systemPrompt: SYSTEM,
    messages: [{ role: 'user', content }],
    correlation: { requestId: 'request-input-count', callType: 'chat' },
  };
}

function ask(llm: LLMClient, kind: 'stream' | 'complete', context: LLMContext) {
  return kind === 'stream' ? llm.stream(context) : llm.complete(context, 'background', { disableRetry: true });
}

/** How often the whole request was counted; the observed output of a cut-off answer is counted apart. */
function requestCounts(): number {
  return vi.mocked(countMessageTokens).mock.calls.filter(([messages]) => messages[0]?.role === 'system').length;
}

async function budgetedInputTokens(context: LLMContext, kind: 'stream' | 'complete'): Promise<number> {
  const { llm } = client('finished', { enabled: true, dailyUsdLimit: 0.5, monthlyUsdLimit: 0.5, currency: 'USD' });
  const refusal = await ask(llm, kind, context).then(() => undefined, (error: unknown) => error);
  for (let error = refusal; error instanceof Error; error = error.cause) {
    if (error instanceof ModelBudgetExceededError) return error.event.estimatedRequestCostUsd;
  }
  throw new Error('The budget did not refuse the request', { cause: refusal });
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.mocked(countMessageTokens).mockReset();
  tokenizer.resetTokenizerState();
});

describe.each(['stream', 'complete'] as const)('input tokens of a %s request', (kind) => {
  it('are not counted for an answer that reports its usage and that no budget asks about', async () => {
    vi.mocked(countMessageTokens).mockImplementation(() => { throw new Error('The request was counted'); });
    const { llm, booked } = client('finished');

    const response = await ask(llm, kind, request([PICTURE, { type: 'text', text: QUESTION }]));

    expect(response.content).toBe('The left one.');
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ status: 'success', inputTokens: 40, outputTokens: 2 });
  });

  it('are booked for an attempt that ends without a usage report', async () => {
    const { llm, booked } = client('aborted');

    await expect(ask(llm, kind, request(QUESTION))).rejects.toThrow();

    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({
      status: 'failure',
      metadata: { unreportedAttemptCharge: 'input_bound' },
      estimatedCostUsd: REQUEST_TOKENS,
    });
  });

  it('are booked with the text an answer broke off after', async () => {
    const { llm, booked } = client('cut_off_after_text');

    await expect(ask(llm, kind, request(QUESTION))).rejects.toThrow();

    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ status: 'failure', settlement: 'partial', inputTokens: REQUEST_TOKENS, outputTokens: 11 });
  });

  it('are counted once although the budget and the booking of a failed attempt both ask', async () => {
    const { llm, booked } = client('aborted', {
      enabled: true, dailyUsdLimit: 1_000, monthlyUsdLimit: 1_000, currency: 'USD',
    });

    await expect(ask(llm, kind, request(QUESTION))).rejects.toThrow();

    expect(booked[0]).toMatchObject({ estimatedCostUsd: REQUEST_TOKENS });
    expect(requestCounts()).toBe(1);
  });

  it('are what a budget that is switched on decides about', async () => {
    expect(await budgetedInputTokens(request(QUESTION), kind)).toBe(REQUEST_TOKENS);
  });

  it('hold a fixed estimate for each picture, whose data never reaches the tokenizer', async () => {
    const text = { type: 'text' as const, text: QUESTION };
    const tokenized: string[] = [];
    // One token for every text it is handed, however the text is wrapped.
    tokenizer.setTokenizerFactory(() => ({
      encode: (part: string) => {
        tokenized.push(part);
        return { length: 1 };
      },
    }));
    const textOnly = await budgetedInputTokens(request([text]), kind);
    const withPictures = await budgetedInputTokens(request([PICTURE, text, PICTURE]), kind);

    expect(tokenized.some(part => part.includes(PICTURE.data.slice(0, 24)))).toBe(false);
    expect(withPictures).toBe(textOnly + 2 * TOKENS_PER_PICTURE);
    // GLM 5.4 charges up to this much for one picture; a budget that expects less can be overrun.
    expect(TOKENS_PER_PICTURE).toBeGreaterThanOrEqual(8_000);
  });

  it('hold the same for a picture in a tool result, and never more than the context window', async () => {
    const text = { type: 'text' as const, text: QUESTION };
    const charged = async (...content: Array<typeof text | typeof PICTURE>) => {
      // The limits are the context window: a budget that saw more would refuse, and nothing would be booked.
      const { llm, booked } = client('aborted', {
        enabled: true, dailyUsdLimit: 200_000, monthlyUsdLimit: 200_000, currency: 'USD',
      });
      const context = {
        systemPrompt: '',
        messages: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'look', content } as unknown as ContextMessage],
      };
      await expect(kind === 'stream'
        ? llm.stream(context)
        : llm.complete(context, 'background', { disableRetry: true })).rejects.toThrow();
      expect(booked).toHaveLength(1);
      return Math.round(Number(booked[0]?.estimatedCostUsd));
    };

    expect(await charged(text, PICTURE)).toBe(await charged(text) + TOKENS_PER_PICTURE);
    expect(await charged(...Array.from({ length: 50 }, () => PICTURE))).toBe(200_000);
  });
});
