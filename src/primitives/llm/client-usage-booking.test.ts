import { describe, expect, it, vi } from 'vitest';
import type { ModelUsageBudgetSpendSnapshot } from '../../shared/telemetry/model-usage.js';
import { askScripted, SCRIPTED_TEXT, scriptedLLMClient } from '../../test-support/scripted-llm-client.js';

const NOTHING_SPENT: ModelUsageBudgetSpendSnapshot = {
  dayKey: '2026-12-25',
  monthKey: '2026-12',
  dailyEstimatedCostUsd: 0,
  monthlyEstimatedCostUsd: 0,
  dailyUnknownCostAttempts: 0,
  monthlyUnknownCostAttempts: 0,
};

describe.each(['stream', 'complete'] as const)('the usage row of a %s request', (kind) => {
  it('is being written when the answer arrives, and the answer does not wait for it', async () => {
    const recordUsageEvent = vi.fn(() => new Promise<void>(() => undefined));
    const llm = scriptedLLMClient('finished', { usageRecorder: { recordUsageEvent } });

    await expect(askScripted(llm, kind, 'Hello')).resolves.toMatchObject({ content: SCRIPTED_TEXT });

    expect(recordUsageEvent).toHaveBeenCalledOnce();
  });

  it('does not hold up the failure of an attempt either', async () => {
    const recordUsageEvent = vi.fn(() => new Promise<void>(() => undefined));
    const llm = scriptedLLMClient('aborted', { usageRecorder: { recordUsageEvent } });

    await expect(askScripted(llm, kind, 'Hello')).rejects.toThrow('aborted');

    expect(recordUsageEvent).toHaveBeenCalledOnce();
  });

  it('costs nobody the answer when it cannot be written', async () => {
    const recordUsageEvent = vi.fn(async () => { throw new Error('the ledger is away'); });
    const llm = scriptedLLMClient('finished', { usageRecorder: { recordUsageEvent } });

    await expect(askScripted(llm, kind, 'Hello')).resolves.toMatchObject({ content: SCRIPTED_TEXT });
  });

  it('has begun before the next call may ask what is left of the budget', async () => {
    const order: string[] = [];
    const llm = scriptedLLMClient('finished', {
      budgetPolicy: { enabled: true, dailyUsdLimit: 1_000, monthlyUsdLimit: 1_000, currency: 'USD' },
      usageRecorder: {
        recordUsageEvent: async () => {
          order.push('booking begun');
          await new Promise<void>(() => undefined);
        },
      },
      usageBudgetQuery: {
        getModelBudgetSpend: async () => {
          order.push('spend read');
          return NOTHING_SPENT;
        },
      },
    });

    await askScripted(llm, kind, 'Hello');
    await askScripted(llm, kind, 'Hello again');

    expect(order).toEqual(['spend read', 'booking begun', 'spend read', 'booking begun']);
  });
});
