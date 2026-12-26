import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextMessage, ModelRegistryBudgetPolicy } from '../../shared/contracts/runtime.js';
import type { ModelUsageEventInput } from '../../shared/telemetry/model-usage.js';
import {
  askScripted,
  SCRIPTED_TEXT,
  scriptedLLMClient,
  type ScriptedAnswer,
} from '../../test-support/scripted-llm-client.js';
import { ModelBudgetExceededError } from './model-budget.js';
import { __test as tokenizer, countMessageTokens, TOKENS_PER_PICTURE } from './tokens.js';

vi.mock('./tokens.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./tokens.js')>();
  return { ...original, countMessageTokens: vi.fn(original.countMessageTokens) };
});

const PICTURE = { type: 'image' as const, data: 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(4_000), mimeType: 'image/png' };
const QUESTION = 'Which of the two ferns on the left needs more water, and why does its neighbour not?';
/** What the scripted request with QUESTION counts, its system prompt and message framing included. */
const REQUEST_TOKENS = 39;

function client(answer: ScriptedAnswer, budgetPolicy?: ModelRegistryBudgetPolicy) {
  const booked: ModelUsageEventInput[] = [];
  const llm = scriptedLLMClient(answer, {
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
    ...(budgetPolicy ? { budgetPolicy } : {}),
  });
  return { llm, booked };
}

/** How often the whole request was counted; the observed output of a cut-off answer is counted apart. */
function requestCounts(): number {
  return vi.mocked(countMessageTokens).mock.calls.filter(([messages]) => messages[0]?.role === 'system').length;
}

/** What a budget that is switched on takes the request to cost: one it refuses names the number. */
async function budgetedInputTokens(content: ContextMessage['content'], kind: 'stream' | 'complete'): Promise<number> {
  const { llm } = client('finished', { enabled: true, dailyUsdLimit: 0.5, monthlyUsdLimit: 0.5, currency: 'USD' });
  const refusal = await askScripted(llm, kind, content).then(() => undefined, (error: unknown) => error);
  for (let error = refusal; error instanceof Error; error = error.cause) {
    if (error instanceof ModelBudgetExceededError) return error.event.estimatedRequestCostUsd;
  }
  throw new Error('The budget did not refuse the request', { cause: refusal });
}

afterEach(() => {
  vi.mocked(countMessageTokens).mockReset();
  tokenizer.resetTokenizerState();
});

describe.each(['stream', 'complete'] as const)('input tokens of a %s request', (kind) => {
  it('are not counted for an answer that reports its usage and that no budget asks about', async () => {
    vi.mocked(countMessageTokens).mockImplementation(() => { throw new Error('The request was counted'); });
    const { llm, booked } = client('finished');

    const response = await askScripted(llm, kind, [PICTURE, { type: 'text', text: QUESTION }]);

    expect(response.content).toBe(SCRIPTED_TEXT);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ status: 'success', inputTokens: 40, outputTokens: 2 });
  });

  it('are booked for an attempt that ends without a usage report', async () => {
    const { llm, booked } = client('aborted');

    await expect(askScripted(llm, kind, QUESTION)).rejects.toThrow();

    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({
      status: 'failure',
      metadata: { unreportedAttemptCharge: 'input_bound' },
      estimatedCostUsd: REQUEST_TOKENS,
    });
  });

  it('are booked with the text an answer broke off after', async () => {
    const { llm, booked } = client('cut_off_after_text');

    await expect(askScripted(llm, kind, QUESTION)).rejects.toThrow();

    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ status: 'failure', settlement: 'partial', inputTokens: REQUEST_TOKENS, outputTokens: 11 });
  });

  it('are counted once although the budget and the booking of a failed attempt both ask', async () => {
    const { llm, booked } = client('aborted', {
      enabled: true, dailyUsdLimit: 1_000, monthlyUsdLimit: 1_000, currency: 'USD',
    });

    await expect(askScripted(llm, kind, QUESTION)).rejects.toThrow();

    expect(booked[0]).toMatchObject({ estimatedCostUsd: REQUEST_TOKENS });
    expect(requestCounts()).toBe(1);
  });

  it('are what a budget that is switched on decides about', async () => {
    expect(await budgetedInputTokens(QUESTION, kind)).toBe(REQUEST_TOKENS);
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
    const textOnly = await budgetedInputTokens([text], kind);
    const withPictures = await budgetedInputTokens([PICTURE, text, PICTURE], kind);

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
