import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWithFleetSession } from '../lib/fleet-session.js';
import { useCompanionAvatar } from './use-companion-avatar.js';

vi.mock('../lib/fleet-session.js', () => ({ openWithFleetSession: vi.fn() }));
const open = vi.mocked(openWithFleetSession);
const manifest = (name: string) => Response.json({
  schema: 'psfn.avatar/1', name, motions: [],
  models: [{ id: 'one', sha256: 'a'.repeat(64), bytes: 10, deviceClass: 'desktop', materialRoles: {} }],
});
const find = (initialProps: { id: string | null; connected: boolean }) =>
  renderHook(({ id, connected }) => useCompanionAvatar(id, connected), { initialProps });

beforeEach(() => { open.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('the avatar a companion brings along', () => {
  it('is asked for once, as soon as she is connected', async () => {
    open.mockImplementation(async () => manifest('Nova'));
    const { result, rerender } = find({ id: 'nova', connected: false });
    expect(result.current.state).toBe('unknown');
    expect(open).not.toHaveBeenCalled();
    rerender({ id: 'nova', connected: true });
    await waitFor(() => { expect(result.current.state).toBe('ready'); });
    expect(open).toHaveBeenCalledWith('/companion-ui/companions/nova/avatar/manifest.json', expect.any(AbortSignal));
    rerender({ id: 'nova', connected: false });
    rerender({ id: 'nova', connected: true });
    expect(result.current.avatar?.manifest.name).toBe('Nova');
    expect(open).toHaveBeenCalledOnce();
  });

  it('is nobody’s business while signed out, and gone after signing out', async () => {
    open.mockImplementation(async () => manifest('Nova'));
    const { result, rerender } = find({ id: null, connected: true });
    expect(open).not.toHaveBeenCalled();
    rerender({ id: 'nova', connected: true });
    await waitFor(() => { expect(result.current.state).toBe('ready'); });
    rerender({ id: null, connected: true });
    expect(result.current).toMatchObject({ state: 'unknown', avatar: null });
    rerender({ id: 'nova', connected: false });
    expect(result.current.state).toBe('unknown');
  });

  it('never shows an answer that belongs to another companion', async () => {
    let answerNova: (response: Response) => void = () => undefined;
    open.mockImplementationOnce(() => new Promise((resolve) => { answerNova = resolve; }));
    open.mockImplementationOnce(async () => new Response('', { status: 404 }));
    const { result, rerender } = find({ id: 'nova', connected: true });
    rerender({ id: 'meadow', connected: true });
    await waitFor(() => { expect(result.current.state).toBe('none'); });
    await act(async () => { answerNova(manifest('Nova')); });
    expect(result.current).toMatchObject({ state: 'none', avatar: null });
    expect(open.mock.calls[0]![1].aborted).toBe(true);
  });

  it('tells a failure from a companion without an avatar, and asks again on request', async () => {
    open.mockImplementationOnce(async () => new Response('', { status: 503 }));
    open.mockImplementationOnce(async () => manifest('Nova'));
    const { result } = find({ id: 'nova', connected: true });
    await waitFor(() => { expect(result.current.state).toBe('failed'); });
    act(() => { result.current.retry(); });
    await waitFor(() => { expect(result.current.state).toBe('ready'); });
  });
});
