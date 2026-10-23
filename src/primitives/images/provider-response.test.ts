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
});
