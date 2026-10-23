import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchImageProviderJson,
  ImageProviderResponseError,
} from './provider-response.js';

describe('fetchImageProviderJson', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts an exact-limit JSON response and rejects one byte over while streaming', async () => {
    const exact = await fetchImageProviderJson({
      fetchImpl: async () => new Response('{"a":10}'),
      input: 'https://provider.example.test/image',
      maxBytes: 8,
    });
    expect(exact).toMatchObject({ ok: true, payload: { a: 10 } });

    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('{"a":100}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(fetchImageProviderJson({
      fetchImpl: async () => new Response(oversized),
      input: 'https://provider.example.test/image',
      maxBytes: 8,
    })).rejects.toMatchObject<ImageProviderResponseError>({
      code: 'IMAGE_PROVIDER_RESPONSE_TOO_LARGE',
      details: { maxBytes: 8 },
    });
    expect(cancelled).toBe(true);
  });

  it('rejects an oversized non-JSON error response before retaining provider text', async () => {
    await expect(fetchImageProviderJson({
      fetchImpl: async () => new Response('123456789', { status: 502 }),
      input: 'https://provider.example.test/image',
      maxBytes: 8,
    })).rejects.toMatchObject<ImageProviderResponseError>({
      code: 'IMAGE_PROVIDER_RESPONSE_TOO_LARGE',
      details: { maxBytes: 8, status: 502 },
    });
  });

  it('keeps the deadline active after headers and a later request recovers', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        },
      }),
    ));
    const pending = fetchImageProviderJson({
      fetchImpl: fetchImpl as typeof fetch,
      input: 'https://provider.example.test/stall',
      maxBytes: 1024,
      timeoutMs: 20,
    });
    const timeoutAssertion = expect(pending).rejects.toMatchObject<ImageProviderResponseError>({
      code: 'IMAGE_PROVIDER_RESPONSE_TIMEOUT',
      details: { timeoutMs: 20 },
    });
    await vi.advanceTimersByTimeAsync(21);
    await timeoutAssertion;

    fetchImpl.mockImplementationOnce(async () => new Response('{"ok":true}'));
    await expect(fetchImageProviderJson({
      fetchImpl: fetchImpl as typeof fetch,
      input: 'https://provider.example.test/recovered',
      maxBytes: 1024,
    })).resolves.toMatchObject({ payload: { ok: true } });
  });

  it('does not await a never-settling body cancellation after declared overflow', async () => {
    vi.useFakeTimers();
    let cancelCalled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelCalled = true;
        return new Promise<void>(() => {});
      },
    }), {
      headers: { 'content-length': '9' },
    });
    const settled = vi.fn();
    void fetchImageProviderJson({
      fetchImpl: async () => response,
      input: 'https://provider.example.test/declared-overflow',
      maxBytes: 8,
      timeoutMs: 20,
    }).then(
      () => settled('resolved'),
      (error: ImageProviderResponseError) => settled(error.code),
    );

    await vi.advanceTimersByTimeAsync(21);
    expect(cancelCalled).toBe(true);
    expect(settled).toHaveBeenCalledWith('IMAGE_PROVIDER_RESPONSE_TOO_LARGE');
  });

  it('does not await a rejecting or never-settling reader cancellation after streamed overflow', async () => {
    vi.useFakeTimers();
    const cancelModes = ['reject', 'stall'] as const;
    for (const mode of cancelModes) {
      const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from('123456789'));
        },
        cancel() {
          return mode === 'reject'
            ? Promise.reject(new Error('UNTRUSTED_CANCEL_REJECTION'))
            : new Promise<void>(() => {});
        },
      }));
      const settled = vi.fn();
      void fetchImageProviderJson({
        fetchImpl: async () => response,
        input: `https://provider.example.test/stream-${mode}`,
        maxBytes: 8,
        timeoutMs: 20,
      }).then(
        () => settled('resolved'),
        (error: ImageProviderResponseError) => settled(error.code),
      );
      await vi.advanceTimersByTimeAsync(21);
      expect(settled).toHaveBeenCalledWith('IMAGE_PROVIDER_RESPONSE_TOO_LARGE');
    }
  });
});
