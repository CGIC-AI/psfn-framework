import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelUsageEventInput } from './model-usage.js';

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ createComponentLogger: () => log }));

import { bookModelUsage } from './model-usage-booking.js';

const EVENT: ModelUsageEventInput = {
  logicalCallId: 'call-1',
  status: 'success',
  callKind: 'chat',
  attribution: { requestId: 'request-1', purpose: 'chat' },
  provider: 'provider-a',
  model: 'model-a',
  inputTokens: 100,
  outputTokens: 20,
  estimatedCostUsd: 0.02,
};

describe('bookModelUsage', () => {
  beforeEach(() => {
    log.error.mockClear();
  });

  it('has begun the write when it returns', () => {
    const recordUsageEvent = vi.fn(() => new Promise<void>(() => undefined));

    bookModelUsage({ recordUsageEvent }, EVENT);

    expect(recordUsageEvent).toHaveBeenCalledExactlyOnceWith(EVENT);
  });

  it.each([
    ['cannot write it', async () => { throw new Error('the ledger is away'); }],
    ['throws at once', () => { throw new Error('the ledger is away'); }],
  ])('names a lost row in the log, and throws at nobody, when the recorder %s', async (_how, recordUsageEvent) => {
    expect(() => bookModelUsage({ recordUsageEvent }, EVENT)).not.toThrow();

    await vi.waitFor(() => expect(log.error).toHaveBeenCalledOnce());
    expect(log.error.mock.calls[0]?.[1]).toMatchObject({
      requestId: 'request-1',
      provider: 'provider-a',
      model: 'model-a',
      totalTokens: 120,
      costUsd: 0.02,
    });
  });
});
