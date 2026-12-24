import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserEmbodimentPort, BrowserEmbodimentStatus } from '../lib/api/primary-embodiment.js';
import { useActsHere } from './use-primary-embodiment.js';

const status = (primaryPresent: boolean, currentDeviceIsPrimary = false): BrowserEmbodimentStatus =>
  ({ generation: 1, version: 1, primaryPresent, currentDeviceIsPrimary, lastDecision: null });
const portOf = (read: BrowserEmbodimentPort['read']) => ({ read: vi.fn(read), handoff: vi.fn() });
const look = (initialProps: { port?: BrowserEmbodimentPort; looking: boolean }) =>
  renderHook(({ port, looking }) => useActsHere(port, looking), { initialProps });

afterEach(() => { vi.useRealTimers(); });

describe('where she acts', () => {
  it('is here on a connection that knows no primary embodiment', () => {
    expect(look({ looking: true }).result.current).toBe(true);
  });

  it.each([
    ['this device is her primary', status(true, true), true],
    ['nobody is her primary', status(false), true],
    ['another device is her primary', status(true), false],
  ])('when %s', async (_name, answer, acts) => {
    const port = portOf(async () => answer);
    const { result } = look({ port, looking: true });
    expect(result.current).toBe(false);
    await act(async () => undefined);
    expect(result.current).toBe(acts);
    expect(port.handoff).not.toHaveBeenCalled();
  });

  it('is not here while the answer is missing', async () => {
    const { result } = look({ port: portOf(async () => { throw new Error('timed out'); }), looking: true });
    await act(async () => undefined);
    expect(result.current).toBe(false);
  });

  it('is asked only while somebody looks, and again after a while', async () => {
    vi.useFakeTimers();
    const port = portOf(async () => status(true, true));
    const { result, rerender } = look({ port, looking: false });
    expect(port.read).not.toHaveBeenCalled();
    rerender({ port, looking: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toBe(true);
    port.read.mockResolvedValue(status(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current).toBe(false);
    rerender({ port, looking: false });
    const asked = port.read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(port.read).toHaveBeenCalledTimes(asked);
  });

  it('forgets the answer of an earlier connection', async () => {
    const { result, rerender } = look({ port: portOf(async () => status(true, true)), looking: true });
    await waitFor(() => { expect(result.current).toBe(true); });
    rerender({ port: portOf(() => new Promise(() => undefined)), looking: true });
    expect(result.current).toBe(false);
  });
});
