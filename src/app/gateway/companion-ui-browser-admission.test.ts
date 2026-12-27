import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { clearDiagnosticLogRingBufferForTests, getRecentDiagnosticLogRecords } from '../../shared/logger.js';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';
import type { FleetAuthRole } from '../../system/config/fleet-auth-config.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  startCompanionUiSurface,
  SURFACE_ADMIN_TOKEN,
  SURFACE_ORIGIN,
  type CompanionUiSurface,
  type SurfaceSocket,
} from './__tests__/companion-ui-surface.js';

const HOST = new URL(SURFACE_ORIGIN).host;
const AUTHORITY_POLL_MS = 5_000;
/** The deployment serves the PWA. */
const PWA_ENV = {
  FLEET_SSO_COMPANION_UI_ORIGIN: 'http://companion-ui.internal.test:19200',
  FLEET_SSO_COMPANION_UI_COMPANION_ID: COMPANION_ONE,
};

describe('A signed-in browser at the gateway', () => {
  let surface: CompanionUiSurface;
  let token: string;

  beforeEach(async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    token = surface.authority.signIn(PERSON_ONE);
  });

  afterEach(async () => { await surface.close(); });

  it('is admitted with the fleet session alone and told what it may do', async () => {
    const browser = await surface.openBrowser(COMPANION_ONE, token);
    await expect(browser.configure('reply.deltas.v1', 'thread.history.v1')).resolves.toEqual({
      schemaVersion: 1,
      type: 'session.ready',
      device: { id: 'browser', label: 'Browser' },
      capabilities: ['text', 'vision', 'image_upload', 'touch', 'avatar'],
      telemetryScopes: ['status', 'approvals', 'artifacts', 'tool_activity', 'emotion'],
      eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1'],
    });
    await expect(browser.say('hello')).resolves.toMatchObject({ ok: true, result: { content: 'Reply to: hello' } });
  });

  it('finds its session among the other cookies of the host', async () => {
    await expect(surface.upgrade(COMPANION_ONE, {
      Cookie: `theme=dark; ${surface.sessionCookie(token)}; psfn_token=not-the-admin-token`,
    })).resolves.not.toBeTypeOf('number');
  });

  it('stays the operator when the browser also holds the administrator key', async () => {
    const browser = await surface.upgrade(COMPANION_ONE, {
      Cookie: `psfn_token=${SURFACE_ADMIN_TOKEN}; ${surface.sessionCookie(token)}`,
    }) as SurfaceSocket;
    await expect(browser.configure()).resolves.toMatchObject({ device: { id: 'operator-key' } });
  });

  it.each([
    ['another origin', { Origin: 'https://elsewhere.example.test' }],
    ['the origin over plain HTTP', { Origin: `http://${HOST}` }],
    ['another host', { Host: 'elsewhere.example.test' }],
    ['the host with a port', { Host: `${HOST}:443` }],
    ['an administrator bearer', { Authorization: `Bearer ${SURFACE_ADMIN_TOKEN}` }],
    ['an unknown bearer', { Authorization: 'Bearer some-other-credential' }],
    ['a WebSocket subprotocol', { 'Sec-WebSocket-Protocol': 'psfn' }],
    ['a forged channel', { 'x-psfn-channel-id': 'companion-ui-thread:anything' }],
    ['a forged author', { 'x-psfn-author-id': 'somebody-else' }],
    ['a forged capability', { 'x-psfn-request-capability': 'forged' }],
    ['a forged Hub device', { 'x-psfn-hub-device-assertion': 'forged' }],
    ['a forged client certificate', { 'x-psfn-client-cert-fingerprint-sha256': 'a'.repeat(64) }],
    ['any other gateway header', { 'x-psfn-anything': '1' }],
    ['an identity claim', { 'x-identity-claim-type': 'external-channel' }],
    ['a bare channel header', { 'x-channel-id': 'companion-ui-thread:anything' }],
    ['a bare contact header', { 'x-canonical-contact-id': 'contact-person-two' }],
    ['a bare companion header', { 'x-companion-id': COMPANION_TWO }],
  ])('is refused with %s', async (_what, headers) => {
    await expect(surface.upgrade(COMPANION_ONE, { Cookie: surface.sessionCookie(token), ...headers })).resolves.toBe(403);
    expect(surface.authority.resolved, 'refused before any authority lookup').toEqual([]);
  });

  it.each([
    ['no origin', (cookie: string) => [`Host: ${HOST}`, `Cookie: ${cookie}`]],
    ['two origins', (cookie: string) => [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${cookie}`,
    ]],
    ['two session cookies in one header', (cookie: string) => [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${cookie}; ${cookie}`,
    ]],
    ['two cookie headers', (cookie: string) => [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${cookie}`, `Cookie: ${cookie}`,
    ]],
    ['a second cookie header without a session', (cookie: string) => [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${cookie}`, 'Cookie: theme=dark',
    ]],
    ['a malformed session cookie', (cookie: string) => [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${cookie}x`,
    ]],
  ])('is refused with %s', async (_what, headers) => {
    await expect(surface.upgradeRaw(COMPANION_ONE, headers(surface.sessionCookie(token)))).resolves.toBe(403);
    expect(surface.authority.resolved).toEqual([]);
  });

  it('is refused with a second host, like every request to the gateway', async () => {
    await expect(surface.upgradeRaw(COMPANION_ONE, [
      `Host: ${HOST}`, 'Host: elsewhere.example.test', `Origin: ${SURFACE_ORIGIN}`, `Cookie: ${surface.sessionCookie(token)}`,
    ])).resolves.toBe(400);
    expect(surface.authority.resolved).toEqual([]);
  });

  it('is refused with a second bearer beside the operator key', async () => {
    const keyed = [`Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`, `Authorization: Bearer ${SURFACE_ADMIN_TOKEN}`];
    await expect(surface.upgradeRaw(COMPANION_ONE, keyed)).resolves.toBe(101);
    await expect(surface.upgradeRaw(COMPANION_ONE, [...keyed, 'Authorization: Bearer another'])).resolves.toBe(403);
  });

  it('is refused without a session', async () => {
    await surface.close();
    surface = await startCompanionUiSurface({ env: PWA_ENV });
    await expect(surface.upgrade(COMPANION_ONE, {})).resolves.toBe(403);
    await expect(surface.upgrade(COMPANION_ONE, { Cookie: 'theme=dark' })).resolves.toBe(403);
  });

  it('learns from the session status whether and where to connect', async () => {
    await surface.close();
    const displayOrigin = 'https://display.example.test';
    surface = await startCompanionUiSurface({ env: { ...PWA_ENV, COMPANION_UI_DISPLAY_ORIGIN: displayOrigin } });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const status = async (headers: Record<string, string>): Promise<Record<string, unknown>> => {
      const [response] = await once(get({
        host: '127.0.0.1', port: surface.port, path: '/v1/fleet-auth/session/status', headers: { Host: HOST, ...headers },
      }), 'response') as [IncomingMessage];
      expect(response.headers['x-companion-display-origin']).toBe(headers.Cookie ? displayOrigin : undefined);
      let body = '';
      for await (const chunk of response) body += String(chunk);
      return JSON.parse(body) as Record<string, unknown>;
    };

    await expect(status({}), 'nowhere to connect').resolves.toEqual({
      schemaVersion: 1, state: 'signed_out', guestMode: 'disabled',
    });
    const cookie = surface.sessionCookie(surface.authority.signIn(PERSON_ONE));
    const signedIn = await status({ Cookie: cookie });
    expect(signedIn).toMatchObject({
      state: 'signed_in', guestMode: 'disabled', human: { provider: 'discord', role: 'member' },
      websocketPath: `/companion-ui/companions/${COMPANION_ONE}/ws`,
    });
    await expect(surface.upgrade(COMPANION_ONE, { Cookie: cookie })).resolves.not.toBeTypeOf('number');
    const control = new WebSocket(`ws://127.0.0.1:${surface.port}/companion-ui/companions/${COMPANION_ONE}/display`,
      { headers: { Host: HOST, Origin: SURFACE_ORIGIN, Cookie: cookie } });
    try {
      const [initial] = await once(control, 'message') as [Buffer];
      expect(JSON.parse(initial.toString())).toEqual({ type: 'idle' });
    } finally {
      control.close();
    }
  });

  it('is told which companions admit it, whether or not the gateway hosts the PWA', async () => {
    const list = async (session: string): Promise<{ status?: number; companionIds?: string[] }> => {
      const [response] = await once(get({
        host: '127.0.0.1', port: surface.port, path: '/v1/fleet-auth/companions',
        headers: { Host: HOST, Cookie: surface.sessionCookie(session) },
      }), 'response') as [IncomingMessage];
      let body = '';
      for await (const chunk of response) body += String(chunk);
      const { companions } = JSON.parse(body) as { companions?: Array<{ companionId: string }> };
      return { status: response.statusCode, companionIds: companions?.map(companion => companion.companionId) };
    };
    await expect(list(token)).resolves.toEqual({ status: 200, companionIds: [COMPANION_ONE] });
    await expect(surface.upgrade(COMPANION_ONE, { Cookie: surface.sessionCookie(token) })).resolves.not.toBeTypeOf('number');
    surface.authority.signOut(token);
    await expect(list(token)).resolves.toMatchObject({ status: 401 });
  });

  it('is refused for a session that is unknown, ended or not allowed at this companion', async () => {
    const refused = (companionId: string, session: string) => surface.upgrade(companionId, {
      Cookie: surface.sessionCookie(session),
    });
    await expect(refused(COMPANION_ONE, randomBytes(32).toString('base64url'))).resolves.toBe(403);
    await expect(refused(COMPANION_TWO, token), 'a companion this person has no role at').resolves.toBe(403);
    await expect(refused('33333333-3333-4333-8333-333333333333', token), 'an unknown companion').resolves.toBe(403);

    surface.authority.signOut(token);
    await expect(refused(COMPANION_ONE, token)).resolves.toBe(403);
    const old = surface.authority.signIn(PERSON_ONE);
    surface.authority.expire(old);
    await expect(refused(COMPANION_ONE, old)).resolves.toBe(403);
  });

  it('is turned away with a trace for the operator when the authority store does not answer', async () => {
    clearDiagnosticLogRingBufferForTests();
    const upgrade = (session: string) => surface.upgrade(COMPANION_ONE, { Cookie: surface.sessionCookie(session) });
    await expect(upgrade(randomBytes(32).toString('base64url')), 'an ordinary refusal').resolves.toBe(403);
    expect(getRecentDiagnosticLogRecords()).toEqual([]);

    surface.authority.breakDown();
    await expect(upgrade(token)).resolves.toBe(503);
    expect(getRecentDiagnosticLogRecords()).toEqual([
      expect.objectContaining({ level: 'error', message: 'Companion UI upgrade failed' }),
    ]);
  });

  it('leaves nothing behind when a stranger resets the connection before being known', async () => {
    surface.authority.hang();
    const stranger = [
      `Host: ${HOST}`, `Origin: ${SURFACE_ORIGIN}`,
      `Cookie: ${surface.sessionCookie(randomBytes(32).toString('base64url'))}`,
    ];
    const places = WEBSOCKET_OUTPUT_LIMITS.maxConnections;
    const strangers = Array.from({ length: places }, () => surface.askRaw(COMPANION_ONE, stranger));
    await eventually(() => expect(surface.authority.resolved).toHaveLength(places));
    await expect(surface.upgradeRaw(COMPANION_ONE, stranger), 'every place is taken').resolves.toBe(503);

    // An error nobody listens for would end the gateway, and this test run.
    for (const connection of strangers) connection.resetAndDestroy();
    surface.authority.recover();
    await eventually(async () => {
      await expect(surface.upgrade(COMPANION_ONE, { Cookie: surface.sessionCookie(token) }))
        .resolves.not.toBeTypeOf('number');
    });
  });

  it('needs no operator key in the deployment', async () => {
    await surface.close();
    surface = await startCompanionUiSurface({ env: { ADMIN_TOKEN: undefined } });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const browser = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await browser.configure();
    await expect(browser.say('hello')).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ['guest', ['status', 'emotion']],
    ['member', ['status', 'artifacts', 'tool_activity', 'emotion']],
    ['admin', ['status', 'approvals', 'artifacts', 'tool_activity', 'emotion']],
  ] as const)('offers a %s only what that role may read', async (role: FleetAuthRole, telemetryScopes) => {
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, role);
    const browser = await surface.openBrowser(COMPANION_ONE, token);
    await expect(browser.configure()).resolves.toMatchObject({
      telemetryScopes,
      eventCapabilities: role === 'admin' ? ['approvals.v2'] : [],
    });
  });

  it('offers nothing the operator took away from the role', async () => {
    await surface.close();
    surface = await startCompanionUiSurface({
      disabledActionsByRole: { owner: ['confirmations.read'], admin: [], member: [], guest: [] },
    });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    const browser = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await expect(browser.configure()).resolves.toMatchObject({
      telemetryScopes: ['status', 'artifacts', 'tool_activity', 'emotion'],
      eventCapabilities: [],
    });
  });

  it('may not talk when the operator left the role only the right to read', async () => {
    await surface.close();
    surface = await startCompanionUiSurface({
      disabledActionsByRole: { owner: ['companion.interact'], admin: [], member: [], guest: [] },
    });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    const browser = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await browser.configure();
    await expect(browser.say('hello')).resolves.toMatchObject({ ok: false, error: { code: 'denied' } });
    expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
  });

  describe('once its authority is gone', () => {
    const losses: ReadonlyArray<readonly [string, () => void]> = [
      ['the person signs out', () => surface.authority.signOut(token)],
      ['the session expires', () => surface.authority.expire(token)],
      ['the role changes', () => surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member')],
      ['the companion is taken away', () => surface.authority.removeCompanion(PERSON_ONE, COMPANION_ONE)],
      ['the fleet revokes every session', () => surface.authority.advanceGlobalEpoch()],
      ['the contact binding is replaced', () => surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner', {
        bindingId: '99999999-9999-4999-8999-999999999999',
      })],
    ];

    it.each(losses)('refuses the next frame and closes when %s', async (_what, lose) => {
      const browser = await surface.openBrowser(COMPANION_ONE, token);
      await browser.configure('thread.history.v1');
      await browser.say('while signed in');

      lose();
      await expect(browser.say('after that')).resolves.toMatchObject({ ok: false, error: { code: 'denied' } });
      await expect(browser.closed).resolves.toEqual({ code: 4403, reason: 'action denied' });
      expect(surface.agent(COMPANION_ONE).turns.map(turn => turn.content)).toEqual(['while signed in']);
    });

    it.each(losses)('withholds the next event and closes when %s', async (_what, lose) => {
      const browser = await surface.openBrowser(COMPANION_ONE, token);
      await browser.configure();
      await browser.say('hello');
      const channelId = surface.agent(COMPANION_ONE).turns[0]!.channelId;

      lose();
      await surface.eventBus.emit('companion.tool.activity', {
        payload: { id: 'tool-1', tool: 'web.search', phase: 'started', timestamp: new Date().toISOString() },
        channelId, companionId: COMPANION_ONE, timestamp: Date.now(),
      });
      await expect(browser.closed).resolves.toEqual({ code: 4401, reason: 'authority changed' });
      expect(browser.frames.filter(frame => frame.type === 'event')).toEqual([]);
    });

    it('closes a silent socket on the next authority poll', async () => {
      const other = surface.authority.signIn(PERSON_ONE);
      const leaving = await surface.openBrowser(COMPANION_ONE, token);
      const staying = await surface.openBrowser(COMPANION_ONE, other);
      await leaving.configure();
      await staying.configure();

      surface.authority.signOut(token);
      await expect(leaving.closed).resolves.toEqual({ code: 4401, reason: 'authority changed' });
      await expect(staying.say('still here')).resolves.toMatchObject({ ok: true });

      // The audit log holds the admission and what the person did, not every poll.
      const asked = surface.authority.resolved.filter(request => request.sessionToken === other);
      expect(asked.length).toBeGreaterThan(2);
      expect(asked.filter(request => !request.confirmsEventId).map(request => request.action))
        .toEqual(['companion.read', 'companion.interact']);
    }, 15_000);

    it('ends a reply by the second poll when the authority store never answers the first', async () => {
      // Only the poll runs on this clock.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        let finish: () => void = () => undefined;
        surface.agent(COMPANION_ONE).respond = async ({ stream }) => {
          await stream('Once upon');
          await new Promise<void>(resolve => { finish = resolve; });
          return 'Once upon a time.';
        };
        const browser = await surface.openBrowser(COMPANION_ONE, token);
        await browser.configure('reply.deltas.v1');
        const turn = browser.send('companion.interact', 'conversation.interact', { content: 'tell me a story' });
        await eventually(() => expect(browser.deltas(turn)).toBe('Once upon'));
        await vi.advanceTimersByTimeAsync(3 * AUTHORITY_POLL_MS);
        expect(browser.socket.readyState, 'open for as long as each poll is answered').toBe(WebSocket.OPEN);

        surface.authority.signOut(token);
        surface.authority.hang();
        await vi.advanceTimersByTimeAsync(2 * AUTHORITY_POLL_MS);
        await expect(browser.closed).resolves.toEqual({ code: 4401, reason: 'authority changed' });
        finish();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([
    ['a channel in the body', {
      schemaVersion: 1, requestId: 'forged', action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'hello', channelId: 'companion-ui-thread:anything' },
    }],
    ['a principal in the body', {
      schemaVersion: 1, requestId: 'forged', action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'hello', principalId: PERSON_ONE.principalId },
    }],
    ['a channel beside the body', {
      schemaVersion: 1, requestId: 'forged', action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'hello' }, channelId: 'companion-ui-thread:anything',
    }],
    ['a companion beside the body', {
      schemaVersion: 1, requestId: 'forged', action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'hello' }, companionId: COMPANION_TWO,
    }],
    ['a channel to read history from', {
      schemaVersion: 1, requestId: 'forged', action: 'companion.read', resource: 'conversation.history',
      body: { channelId: 'companion-ui-thread:anything' },
    }],
    ['a Hub session renewal', {
      schemaVersion: 1, type: 'hub.session.renew', requestId: 'forged', assertion: 'forged',
    }],
    ['itself as the device she is in', {
      schemaVersion: 1, requestId: 'forged', action: 'embodiment.handoff', resource: 'embodiment.handoff',
      body: { expectedGeneration: 0, decisionId: '22222222-2222-4222-8222-222222222222', reason: 'user_requested' },
    }],
  ])('closes the socket on a frame that names %s', async (_what, frame) => {
    const browser = await surface.openBrowser(COMPANION_ONE, token);
    await browser.configure('thread.history.v1');
    browser.sendRaw(frame);
    await expect(browser.closed).resolves.toMatchObject({ code: 4403 });
    await eventually(() => expect(browser.frames.at(-1)).toMatchObject({ ok: false, error: { code: 'denied' } }));
    expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
  });
});
