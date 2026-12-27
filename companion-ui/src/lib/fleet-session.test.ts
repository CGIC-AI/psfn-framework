import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markConversation } from './fleet-session-renewal.js';
import {
  FleetSessionClient,
  FleetSessionProtocolError,
  openWithFleetSession,
  parseFleetSessionStatus,
} from './fleet-session.js';

const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const WS_PATH = `/companion-ui/companions/${COMPANION_ID}/ws`;
const SIGNED_IN = {
  schemaVersion: 1,
  state: 'signed_in',
  displayStateBinding: 'a'.repeat(64),
  websocketPath: WS_PATH,
  human: { provider: 'discord', label: 'Discord user', role: 'member' },
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Cache-Control': 'no-store, private', 'Content-Type': 'application/json' },
  });
}

/** Another page of this browser is in the middle of a conversation. */
let talkingElsewhere = false;

beforeEach(() => {
  localStorage.clear();
  talkingElsewhere = false;
  vi.stubGlobal('navigator', {
    locks: {
      query: async () => ({ held: talkingElsewhere ? [{ name: 'fleet-session-conversation', mode: 'shared' }] : [] }),
      request: async <T>(
        _name: string,
        _options: LockOptions,
        callback: () => Promise<T>,
      ): Promise<T> => await callback(),
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fleet session protocol', () => {
  it('accepts only exact sanitized status variants', () => {
    expect(parseFleetSessionStatus(SIGNED_IN)).toEqual(SIGNED_IN);
    expect(parseFleetSessionStatus({ schemaVersion: 1, state: 'signed_out' })).toEqual({ schemaVersion: 1, state: 'signed_out' });
  });

  it('reads the same from a gateway that still says there are no guests, and accepts no guest', () => {
    const signedOut = { schemaVersion: 1, state: 'signed_out' };
    expect(parseFleetSessionStatus({ ...SIGNED_IN, guestMode: 'disabled' })).toEqual(SIGNED_IN);
    expect(parseFleetSessionStatus({ ...signedOut, guestMode: 'disabled' })).toEqual(signedOut);
    expect(() => parseFleetSessionStatus({ ...SIGNED_IN, guestMode: 'explicit' })).toThrow(FleetSessionProtocolError);
    expect(() => parseFleetSessionStatus({ ...signedOut, guestMode: 'explicit', websocketPath: WS_PATH })).toThrow(FleetSessionProtocolError);
  });

  it.each([
    { ...SIGNED_IN, websocketPath: `${WS_PATH}?token=x` },
    { ...SIGNED_IN, human: { ...SIGNED_IN.human, subjectId: 'secret' } },
    { schemaVersion: 1, state: 'signed_out', websocketPath: WS_PATH },
    { schemaVersion: 1, state: 'signed_out', guestMode: 'surprise' },
    { schemaVersion: 1, state: 'signed_out', displayStateBinding: 'a'.repeat(64) },
  ])('rejects malformed or authority-bearing status %#', (value) => {
    expect(() => parseFleetSessionStatus(value)).toThrow(FleetSessionProtocolError);
  });

  it.each([undefined, null, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), COMPANION_ID, 7, {}])(
    'rejects signed-in status with a missing or malformed display binding %j', displayStateBinding => {
      const value = { ...SIGNED_IN, displayStateBinding };
      if (displayStateBinding === undefined) delete value.displayStateBinding;
      expect(() => parseFleetSessionStatus(value)).toThrow(FleetSessionProtocolError);
    },
  );

  it('retains display ownership only in parsed state without sending it as authority', async () => {
    const fetchImpl = vi.fn(async () => json(SIGNED_IN));
    const client = new FleetSessionClient(fetchImpl as typeof fetch);
    await expect(client.readStatus()).resolves.toEqual(SIGNED_IN);
    await client.readStatus();
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(SIGNED_IN.displayStateBinding);
  });

  it('discovers a display only from a signed-in status header without changing the JSON contract', async () => {
    const read = (origin: string, status: unknown = SIGNED_IN) => new FleetSessionClient(async () => {
      const response = json(status);
      response.headers.set('X-Companion-Display-Origin', origin);
      return response;
    }).readStatus();
    const displayOrigin = 'https://display.example.test';
    await expect(read(displayOrigin)).resolves.toEqual({ ...SIGNED_IN, displayOrigin });
    await expect(read(displayOrigin, { schemaVersion: 1, state: 'signed_out' }))
      .resolves.toEqual({ schemaVersion: 1, state: 'signed_out' });
    expect(() => parseFleetSessionStatus({ ...SIGNED_IN, displayOrigin })).toThrow(FleetSessionProtocolError);
    for (const invalid of ['http://display.example.test', displayOrigin + '/elsewhere', 'https://', 'https://u@display.example.test']) {
      await expect(read(invalid)).resolves.toEqual(SIGNED_IN);
    }
  });

  it('reads no-store status and keeps cookies browser-owned', async () => {
    const fetchImpl = vi.fn(async () => json({
      schemaVersion: 1,
      state: 'signed_out',
    }));
    const client = new FleetSessionClient(fetchImpl as typeof fetch);
    await expect(client.readStatus()).resolves.toEqual({
      schemaVersion: 1, state: 'signed_out',
    });
    expect(fetchImpl).toHaveBeenCalledWith('/v1/fleet-auth/session/status', expect.objectContaining({
      credentials: 'include', cache: 'no-store', redirect: 'error',
    }));
  });

  it('uses a transient exact CSRF response for logout without returning it', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({ csrfToken: 'c'.repeat(43) }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new FleetSessionClient(fetchImpl as typeof fetch);
    await expect(client.logout()).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenLastCalledWith('/v1/fleet-auth/logout', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: expect.objectContaining({ 'X-PSFN-CSRF': 'c'.repeat(43) }),
    }));
  });

  it('renews an active Companion UI session before its idle expiry', async () => {
    let now = Date.parse('2026-08-05T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({ csrfToken: 'c'.repeat(43) }))
      .mockResolvedValueOnce(json({
        csrfToken: 'd'.repeat(43),
        principalStatus: 'active',
        idleExpiresAt: '2026-08-05T12:40:00.000Z',
        absoluteExpiresAt: '2026-08-05T20:00:00.000Z',
      }))
      .mockResolvedValueOnce(json({ csrfToken: 'e'.repeat(43) }))
      .mockResolvedValueOnce(json({
        csrfToken: 'f'.repeat(43),
        principalStatus: 'active',
        idleExpiresAt: '2026-08-05T13:00:00.000Z',
        absoluteExpiresAt: '2026-08-05T20:00:00.000Z',
      }));
    const client = new FleetSessionClient(fetchImpl as typeof fetch);

    await expect(client.renewIfDue()).resolves.toBe(true);
    await expect(client.renewIfDue()).resolves.toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    now = Date.parse('2026-08-05T12:20:00.000Z');
    await expect(client.renewIfDue()).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl).toHaveBeenNthCalledWith(4, '/v1/fleet-auth/session/refresh', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: expect.objectContaining({ 'X-PSFN-CSRF': 'e'.repeat(43) }),
    }));
  });

  it('waits for a quiet moment to renew, but not until the session expires', async () => {
    let now = Date.parse('2026-08-05T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchImpl = vi.fn(async (path: string) => json(path.endsWith('/csrf') ? { csrfToken: 'c'.repeat(43) } : {
      csrfToken: 'd'.repeat(43),
      principalStatus: 'active',
      idleExpiresAt: new Date(now + 40 * 60_000).toISOString(),
      absoluteExpiresAt: '2026-08-05T20:00:00.000Z',
    }));
    const client = new FleetSessionClient(fetchImpl as unknown as typeof fetch);
    await client.renewIfDue();

    now += 20 * 60_000;
    await expect(client.renewIfDue(true)).resolves.toBe(false);
    now += 9 * 60_000;
    await expect(client.renewIfDue(true)).resolves.toBe(false);
    now += 60_000;
    await expect(client.renewIfDue(true)).resolves.toBe(true);
    now += 20 * 60_000;
    await expect(client.renewIfDue(false)).resolves.toBe(true);
  });

  describe('with other pages open', () => {
    let now: number;
    const fetchImpl = vi.fn(async (path: string) => json(path.endsWith('/csrf') ? { csrfToken: 'c'.repeat(43) } : {
      csrfToken: 'd'.repeat(43),
      principalStatus: 'active',
      idleExpiresAt: new Date(now + 40 * 60_000).toISOString(),
      absoluteExpiresAt: '2026-08-05T20:00:00.000Z',
    }));
    const openPage = () => new FleetSessionClient(fetchImpl as unknown as typeof fetch);
    beforeEach(() => {
      now = Date.parse('2026-08-05T12:00:00.000Z');
      vi.spyOn(Date, 'now').mockImplementation(() => now);
    });

    it('does not renew again because a page is opened', async () => {
      await expect(openPage().renewIfDue()).resolves.toBe(true);
      now += 19 * 60_000;
      await expect(openPage().renewIfDue()).resolves.toBe(false);
      now += 60_000;
      await expect(openPage().renewIfDue()).resolves.toBe(true);
    });

    it('waits for a conversation on another page as for its own', async () => {
      talkingElsewhere = true;
      // Whoever talks there renews in time. This page cannot know how much is left.
      await expect(openPage().renewIfDue()).resolves.toBe(false);
      talkingElsewhere = false;
      const page = openPage();
      await expect(page.renewIfDue()).resolves.toBe(true);
      talkingElsewhere = true;
      now += 29 * 60_000;
      await expect(page.renewIfDue()).resolves.toBe(false);
      now += 60_000;
      await expect(page.renewIfDue()).resolves.toBe(true);
    });

    it('renews into its own conversation while no page knows how much time is left', async () => {
      talkingElsewhere = true;
      markConversation(true);
      try {
        await expect(openPage().renewIfDue()).resolves.toBe(true);
      } finally {
        markConversation(false);
      }
    });
  });

  it('fails closed when a browser cannot coordinate origin-wide session transitions', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('navigator', {});
    const client = new FleetSessionClient(fetchImpl as typeof fetch);

    await expect(client.readStatus()).rejects.toThrow(/coordination is unavailable/u);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('serializes status and logout on the origin-wide session transition lock', async () => {
    let lockTail = Promise.resolve();
    const requestLock = vi.fn(async <T>(
      _name: string,
      _options: LockOptions,
      callback: () => Promise<T>,
    ): Promise<T> => {
      const previous = lockTail;
      let release = () => {};
      lockTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    });
    vi.stubGlobal('navigator', { locks: { request: requestLock } });
    let activeRequests = 0;
    let maximumActiveRequests = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      activeRequests += 1;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await new Promise(resolve => setTimeout(resolve, 2));
      try {
        const path = String(input);
        if (path === '/v1/fleet-auth/session/status') {
          return json({ schemaVersion: 1, state: 'signed_out' });
        }
        if (path === '/v1/fleet-auth/session/csrf') return json({ csrfToken: 'c'.repeat(43) });
        if (path === '/v1/fleet-auth/logout') return new Response(null, { status: 204 });
        throw new Error(`Unexpected request: ${path}`);
      } finally {
        activeRequests -= 1;
      }
    });
    const client = new FleetSessionClient(fetchImpl as typeof fetch);

    await expect(Promise.all([client.readStatus(), client.logout()])).resolves.toHaveLength(2);

    expect(requestLock).toHaveBeenCalledTimes(2);
    expect(new Set(requestLock.mock.calls.map(call => call[0]))).toEqual(
      new Set(['fleet-session-transition']),
    );
    expect(requestLock.mock.calls.map(call => call[1].mode)).toEqual(['shared', 'exclusive']);
    expect(requestLock.mock.calls.every(call => call[1].signal instanceof AbortSignal)).toBe(true);
    expect(maximumActiveRequests).toBe(1);
  });
});

describe('ADMIN_TOKEN key mode (key-or-SSO ruling)', () => {
  const KEY_SIGNED_IN = {
    ...SIGNED_IN,
    human: { provider: 'admin_token', label: 'Administrator', role: 'owner' },
  };

  it('accepts a key-mode status and neither renews nor uses the SSO logout', async () => {
    expect(parseFleetSessionStatus(KEY_SIGNED_IN)).toEqual(KEY_SIGNED_IN);
    const fetchImpl = vi.fn(async (path: RequestInfo | URL) => (
      String(path) === '/fleet/logout' ? new Response(null, { status: 204 }) : json(KEY_SIGNED_IN)
    ));
    const client = new FleetSessionClient(fetchImpl as unknown as typeof fetch);
    await client.readStatus();
    await client.renewIfDue();
    await client.logout();
    expect(fetchImpl.mock.calls.map(call => String(call[0]))).toEqual([
      '/v1/fleet-auth/session/status',
      '/fleet/logout',
    ]);
  });

  it('still rejects unknown providers', () => {
    expect(() => parseFleetSessionStatus({
      ...SIGNED_IN,
      human: { provider: 'github', label: 'x', role: 'owner' },
    })).toThrow(FleetSessionProtocolError);
  });
});

describe('private downloads', () => {
  it('carry the session, bypass every cache and hold the session only until the answer begins', async () => {
    let holding = false;
    vi.stubGlobal('navigator', { locks: { request: async <T>(_name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> => {
      holding = true;
      try { return await callback(); } finally { holding = false; }
    } } });
    let finish: () => void = () => undefined;
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => {
      expect(holding).toBe(true);
      return new Response(new ReadableStream({ start(controller) { finish = () => { controller.close(); }; } }));
    });
    vi.stubGlobal('fetch', fetchImpl);
    const response = await openWithFleetSession('/private/file', new AbortController().signal);
    expect(holding).toBe(false);
    expect(fetchImpl).toHaveBeenCalledWith('/private/file', expect.objectContaining({ credentials: 'include', redirect: 'error' }));
    finish();
    await expect(response.text()).resolves.toBe('');
  });

  it('end with their owner, not with the time limit for an answer', async () => {
    const limit = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    let used: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => { used = init.signal; return new Response('body'); }));
    const owner = new AbortController();
    await openWithFleetSession('/private/file', owner.signal);
    limit.abort();
    expect(used?.aborted).toBe(false);
    owner.abort();
    expect(used?.aborted).toBe(true);
  });
});
