import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useFleetRouting } from './use-fleet-routing.js';

const mocks = vi.hoisted(() => ({
  readApprovals: vi.fn(),
  readRoutingSnapshot: vi.fn(),
  renewSession: vi.fn(),
}));

vi.mock('../lib/fleet-roster.js', () => ({
  FleetRosterClient: class {
    readApprovals = mocks.readApprovals;
    readRoutingSnapshot = mocks.readRoutingSnapshot;
  },
}));

const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const WEBSOCKET_PATH = `/companion-ui/companions/${COMPANION_ID}/ws`;
const SESSION = { reconnect: async () => undefined, renewSession: mocks.renewSession };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('fleet routing renewal recovery', () => {
  it('reconnects once it renewed the session, because the open socket belongs to the replaced one', async () => {
    vi.useFakeTimers();
    mocks.renewSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
    mocks.readApprovals.mockResolvedValue({ schemaVersion: 1, approvals: [] });
    const reconnect = vi.fn(async () => undefined);
    renderHook(() => useFleetRouting({
      ...SESSION, accessState: 'signed_in', connect: async () => true, reconnect, reportError: vi.fn(), verifyAccount: async () => true,
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(reconnect).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(reconnect).toHaveBeenCalledOnce();
    expect(mocks.readApprovals).toHaveBeenCalledTimes(3);
  });

  it('does not restore a previous Partner roster after authority is cleared', async () => {
    mocks.renewSession.mockResolvedValue(undefined);
    let finish!: (value: unknown) => void;
    mocks.readRoutingSnapshot.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const connect = vi.fn(async () => true);
    const { result } = renderHook(() => useFleetRouting({ ...SESSION, accessState: 'signed_in', connect, reportError: vi.fn(), verifyAccount: async () => true }));
    let loading!: Promise<void>;
    await act(async () => {
      loading = result.current.load({
        schemaVersion: 1, state: 'signed_in', displayStateBinding: 'a'.repeat(64), guestMode: 'disabled', websocketPath: WEBSOCKET_PATH,
        human: { provider: 'discord', label: 'Partner', role: 'owner' },
      }, 1, () => true, true);
      await Promise.resolve();
    });
    act(() => result.current.clear());
    await act(async () => {
      finish({
        roster: { schemaVersion: 1, companions: [{ companionId: COMPANION_ID, displayName: 'Canopy', websocketPath: WEBSOCKET_PATH }] },
        approvals: { schemaVersion: 1, approvals: [] },
      });
      await loading;
    });
    expect(result.current.roster).toEqual([]);
    expect(result.current.activeCompanionId).toBeNull();
    expect(connect).not.toHaveBeenCalled();
  });

  it('does not surface late polling errors after the Partner logs out', async () => {
    vi.useFakeTimers();
    mocks.renewSession.mockResolvedValue(undefined);
    let fail!: (reason: Error) => void;
    mocks.readApprovals.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const reportError = vi.fn();
    const { result, rerender } = renderHook(({ accessState }) => useFleetRouting({
      ...SESSION, accessState, connect: async () => true, reportError, verifyAccount: async () => true,
    }), { initialProps: { accessState: 'signed_in' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.readApprovals).toHaveBeenCalledOnce();
    act(() => result.current.clear());
    rerender({ accessState: 'signed_out' });
    await act(async () => { fail(new Error('Old Partner approvals failed')); await Promise.resolve(); });
    expect(reportError).not.toHaveBeenCalled();
    expect(result.current.approvals).toEqual([]);
  });

  it('loads with the proven session and retries after a transient startup renewal failure', async () => {
    vi.useFakeTimers();
    const renewalFailure = new Error('Fleet session renewal was unavailable');
    mocks.renewSession.mockRejectedValueOnce(renewalFailure).mockResolvedValue(undefined);
    mocks.readRoutingSnapshot.mockResolvedValue({
      roster: {
        schemaVersion: 1,
        companions: [{
          companionId: COMPANION_ID,
          displayName: 'Canopy',
          websocketPath: WEBSOCKET_PATH,
        }],
      },
      approvals: { schemaVersion: 1, approvals: [] },
    });
    mocks.readApprovals.mockResolvedValue({ schemaVersion: 1, approvals: [] });
    const connect = vi.fn(async () => true);
    const reportError = vi.fn();
    const { result } = renderHook(() => useFleetRouting({
      ...SESSION,
      accessState: 'signed_in',
      connect,
      reportError,
      verifyAccount: async () => true,
    }));

    await act(async () => {
      await result.current.load({
        schemaVersion: 1,
        state: 'signed_in',
        displayStateBinding: 'a'.repeat(64),
        guestMode: 'disabled',
        websocketPath: WEBSOCKET_PATH,
        human: { provider: 'discord', label: 'Partner', role: 'owner' },
      }, 1, () => true, true);
    });

    expect(result.current.roster).toHaveLength(1);
    expect(connect).toHaveBeenCalledWith(WEBSOCKET_PATH, 1);
    expect(reportError).toHaveBeenCalledWith(renewalFailure.message);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.renewSession).toHaveBeenCalledTimes(2);
    expect(mocks.readApprovals).toHaveBeenCalledOnce();
  });
});
