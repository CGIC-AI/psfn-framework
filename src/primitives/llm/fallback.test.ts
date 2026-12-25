import { describe, expect, it, vi } from 'vitest';
import { FallbackRunner, NonRecoverableFallbackError } from './fallback.js';
import { ModelCallPreemptedError } from './model-call-gate.js';
import type { RoutingCandidate } from './routing.js';

const chatPrimary: RoutingCandidate = {
  model: 'primary/model',
  provider: 'openrouter',
  maxTokens: 4096,
};

const chatFallback: RoutingCandidate = {
  model: 'fallback/model',
  provider: 'openrouter',
  maxTokens: 4096,
};

describe('FallbackRunner', () => {
  it('surfaces a model-call gate preemption without trying or cooling down any model (erv1q)', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, connectivityCooldownMs: 1000, now: () => 0 });
    const preemption = new ModelCallPreemptedError(
      'request_base_url::https://coding.example.test/v4',
      'maintenance_reflection',
      'background_continuation',
    );
    const seen: string[] = [];

    await expect(runner.run('chat', [chatPrimary, chatFallback], async (candidate) => {
      seen.push(candidate.model);
      throw preemption;
    })).rejects.toBe(preemption);
    expect(seen).toEqual([chatPrimary.model]);

    // Not a failure of the primary: the next run starts on it again.
    const next = await runner.run('chat', [chatPrimary, chatFallback], async (candidate) => candidate.model);
    expect(next).toMatchObject({ attempts: 1, result: chatPrimary.model });
  });

  it('falls back to the next candidate after retryable failure', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const seen: string[] = [];

    const result = await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        seen.push(candidate.model);
        if (candidate.model === chatPrimary.model) {
          throw new Error('timeout');
        }
        return `ok:${candidate.model}`;
      },
    );

    expect(seen).toEqual([chatPrimary.model, chatFallback.model]);
    expect(result.attempts).toBe(2);
    expect(result.candidate.model).toBe(chatFallback.model);
    expect(result.result).toBe(`ok:${chatFallback.model}`);
  });

  it('cooldowns rate-limited candidates and defers them on subsequent runs', async () => {
    let now = 0;
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => now });

    const firstRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        firstRunSeen.push(candidate.model);
        if (candidate.model === chatPrimary.model) {
          throw new Error('429 rate limit');
        }
        return 'ok';
      },
    );
    expect(firstRunSeen).toEqual([chatPrimary.model, chatFallback.model]);

    const secondRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        secondRunSeen.push(candidate.model);
        return 'ok';
      },
    );
    expect(secondRunSeen[0]).toBe(chatFallback.model);

    now = 2_000;
    const thirdRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        thirdRunSeen.push(candidate.model);
        return 'ok';
      },
    );
    expect(thirdRunSeen[0]).toBe(chatPrimary.model);
  });

  it('cooldowns unreachable candidates and defers them on subsequent runs', async () => {
    let now = 0;
    const runner = new FallbackRunner({ connectivityCooldownMs: 1000, now: () => now });

    const firstRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        firstRunSeen.push(candidate.model);
        if (candidate.model === chatPrimary.model) {
          throw new Error(
            '500 litellm.InternalServerError: OpenAIException - Connection error. '
            + 'Cannot connect to host 192.168.1.43:8000 ssl:default',
          );
        }
        return 'ok';
      },
    );
    expect(firstRunSeen).toEqual([chatPrimary.model, chatFallback.model]);

    const secondRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        secondRunSeen.push(candidate.model);
        return 'ok';
      },
    );
    expect(secondRunSeen[0]).toBe(chatFallback.model);

    now = 2_000;
    const thirdRunSeen: string[] = [];
    await runner.run(
      'chat',
      [chatPrimary, chatFallback],
      async (candidate) => {
        thirdRunSeen.push(candidate.model);
        return 'ok';
      },
    );
    expect(thirdRunSeen[0]).toBe(chatPrimary.model);
  });

  it('fails fast for context overflow without trying next candidate', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const execute = vi.fn(async (_candidate: RoutingCandidate) => {
      throw new Error('maximum context length exceeded');
    });

    await expect(
      runner.run('chat', [chatPrimary, chatFallback], execute),
    ).rejects.toThrow(/context length|maximum context length/);

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('surfaces payment-required errors without spending against a fallback candidate', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const execute = vi.fn(async (_candidate: RoutingCandidate) => {
      throw Object.assign(new Error('provider payment required'), { status: 402 });
    });

    await expect(
      runner.run('chat', [chatPrimary, chatFallback], execute),
    ).rejects.toThrow('provider payment required');

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('streams from the next candidate when the credit does not cover what the first one may write', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const affordable = 10_000;
    const candidates = [{ ...chatPrimary, maxTokens: 32_768 }, { ...chatFallback, maxTokens: 8_192 }];
    const events: string[] = [];

    for await (const event of runner.runStream(
      'chat',
      candidates,
      (candidate) => (async function* execute() {
        if (candidate.maxTokens! > affordable) {
          throw new Error(
            '402 This request requires more credits, or fewer max_tokens. '
            + `You requested up to ${candidate.maxTokens} tokens, but can only afford ${affordable}.`,
          );
        }
        yield `ok:${candidate.model}`;
      })(),
    )) {
      events.push(event);
    }

    expect(events).toEqual([`ok:${chatFallback.model}`]);
  });

  it('streams through the next candidate after a pre-output failure', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const seen: string[] = [];
    const events: string[] = [];

    for await (const event of runner.runStream(
      'chat',
      [chatPrimary, chatFallback],
      (candidate) => (async function* execute() {
        seen.push(candidate.model);
        if (candidate.model === chatPrimary.model) {
          throw new Error('503 upstream unavailable');
        }
        yield `ok:${candidate.model}`;
      })(),
    )) {
      events.push(event);
    }

    expect(seen).toEqual([chatPrimary.model, chatFallback.model]);
    expect(events).toEqual([`ok:${chatFallback.model}`]);
  });

  it('stops stream fallback when a candidate failure is explicitly non-recoverable', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const seen: string[] = [];

    await expect((async () => {
      for await (const _event of runner.runStream(
        'chat',
        [chatPrimary, chatFallback],
        (candidate) => (async function* execute() {
          seen.push(candidate.model);
          throw new NonRecoverableFallbackError(new Error('stream already committed'));
        })(),
      )) {
        // no-op
      }
    })()).rejects.toThrow(/stream already committed/);

    expect(seen).toEqual([chatPrimary.model]);
  });

  it('stops fallback without a candidate-failure log when the caller cancelled the call (tpkqi)', async () => {
    const runner = new FallbackRunner({ rateLimitCooldownMs: 1000, now: () => 0 });
    const seen: string[] = [];
    const preempted = Object.assign(new Error('Background run preempted by a foreground turn.'), {
      name: 'AgentRunPreemptedError',
    });

    await expect(runner.run('chat', [chatPrimary, chatFallback], async (candidate) => {
      seen.push(candidate.model);
      throw new NonRecoverableFallbackError(preempted, { callerCancelled: true });
    })).rejects.toBe(preempted);

    expect(seen).toEqual([chatPrimary.model]);
  });
});
