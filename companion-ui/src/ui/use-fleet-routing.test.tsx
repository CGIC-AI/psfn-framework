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

describe('choosing another companion', () => {
  const OTHER_ID = '22222222-2222-4222-8222-222222222222';
  const THIRD_ID = '33333333-3333-4333-8333-333333333333';
  const status = {
    schemaVersion: 1, state: 'signed_in', displayStateBinding: 'a'.repeat(64), websocketPath: WEBSOCKET_PATH,
    human: { provider: 'discord', label: 'Partner', role: 'owner' },
  } as const;

  /** A page with three companions that shows the first one, and connections that end when the test says so. */
  async function page() {
    mocks.renewSession.mockResolvedValue(false);
    mocks.readRoutingSnapshot.mockResolvedValue({
      roster: {
        schemaVersion: 1,
        companions: [COMPANION_ID, OTHER_ID, THIRD_ID].map(companionId => ({
          companionId, displayName: companionId.slice(0, 1), websocketPath: `/companion-ui/companions/${companionId}/ws`,
        })),
      },
      approvals: { schemaVersion: 1, approvals: [] },
    });
    const attempts: Array<{ shown: string | null; path: string; end: (stands: boolean) => void }> = [];
    const reportError = vi.fn();
    const view = renderHook(() => {
      const fleet = useFleetRouting({
        ...SESSION, accessState: 'signed_in', reportError, verifyAccount: async () => true,
        connect: path => new Promise<boolean>((end) => { attempts.push({ shown: fleet.activeCompanionIdRef.current, path, end }); }),
      });
      return fleet;
    });
    const load = async (stands = true) => {
      const loading: Array<Promise<void>> = [];
      await act(async () => { loading.push(view.result.current.load(status, 1, () => true, true)); });
      await act(async () => { attempts.at(-1)!.end(stands); await loading[0]; });
    };
    await load();
    attempts.length = 0;
    return {
      attempts,
      load,
      reportError,
      shown: () => view.result.current.activeCompanionId,
      clear: () => { act(() => view.result.current.clear()); },
      async choose(companionId: string) {
        const choice: Array<Promise<boolean>> = [];
        await act(async () => { choice.push(view.result.current.select(companionId)); });
        return { stands: () => choice[0]! };
      },
    };
  }

  it('shows her from the moment her connection is made, not only once it stands', async () => {
    const { attempts, choose, shown } = await page();
    const choice = await choose(OTHER_ID);
    expect([attempts[0]!.shown, shown()]).toEqual([OTHER_ID, OTHER_ID]);
    await act(async () => { attempts[0]!.end(true); });
    expect([await choice.stands(), shown()]).toEqual([true, OTHER_ID]);
  });

  it('goes back to the former one when she cannot be reached, words and all', async () => {
    const { attempts, choose, reportError, shown } = await page();
    const choice = await choose(OTHER_ID);
    await act(async () => { attempts[0]!.end(false); });
    expect(shown()).toBe(COMPANION_ID);
    // Connecting is what puts her own words on the page, so it comes in the same step as her name.
    expect(attempts[1]).toMatchObject({ shown: COMPANION_ID, path: WEBSOCKET_PATH });
    await act(async () => { attempts[1]!.end(true); });
    expect([await choice.stands(), shown()]).toEqual([false, COMPANION_ID]);
    expect(reportError).toHaveBeenCalledExactlyOnceWith('2 could not be reached');
  });

  it('goes back to the one whose connection stood, past a choice that never did', async () => {
    const { attempts, choose, shown } = await page();
    await choose(OTHER_ID);
    await choose(THIRD_ID);
    await act(async () => { attempts[0]!.end(false); attempts[1]!.end(false); });
    expect(shown()).toBe(COMPANION_ID);
    expect(attempts.slice(2)).toMatchObject([{ shown: COMPANION_ID, path: WEBSOCKET_PATH }]);
  });

  it.each([
    ['a newer choice', THIRD_ID],
    ['a page that was loaded anew', OTHER_ID],
    ['a page nobody is signed in to', null],
  ])('leaves %s alone when an older attempt ends', async (what, now) => {
    const { attempts, choose, clear, load, shown } = await page();
    const choice = await choose(OTHER_ID);
    if (now === THIRD_ID) await choose(THIRD_ID);
    else if (now === null) clear();
    else await load();
    expect(shown(), what).toBe(now);
    await act(async () => { attempts[0]!.end(false); });
    expect([await choice.stands(), shown()]).toEqual([false, now]);
  });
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
        schemaVersion: 1, state: 'signed_in', displayStateBinding: 'a'.repeat(64), websocketPath: WEBSOCKET_PATH,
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
