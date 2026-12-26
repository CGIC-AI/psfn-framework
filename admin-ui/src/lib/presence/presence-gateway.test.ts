import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { SatelliteHubWebSocketLike } from '$companion/api/client.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  startCompanionUiSurface,
  SURFACE_ORIGIN,
  type CompanionUiSurface,
} from '../../../../src/app/gateway/__tests__/companion-ui-surface.js';
import { PresenceSession, readAccess, type PresenceView } from './presence-session';

/** Presence in front of the gateway's real surface, which does not host the PWA unless a test says so. */
describe('Presence at the gateway', { timeout: 20_000 }, () => {
  let surface: CompanionUiSurface;
  let session: PresenceSession | undefined;

  afterEach(async () => {
    session?.dispose();
    await surface.close();
  });

  const turns = () => surface.agent(COMPANION_ONE).turns.map(turn => turn.content);

  /** A tab of a browser that holds one session cookie, which another tab may replace. */
  function open(companionId: string, token: string) {
    const browser = { token };
    const phases: string[] = [];
    const returned: string[] = [];
    const notices: Array<string | null> = [];
    const cookie = () => surface.sessionCookie(browser.token);
    const request = (async (path: string) => {
      const [response] = await once(get({
        host: '127.0.0.1', port: surface.port, path,
        headers: { Host: new URL(SURFACE_ORIGIN).host, Cookie: cookie() },
      }), 'response') as [IncomingMessage];
      let body = '';
      for await (const chunk of response) body += String(chunk);
      return new Response(body, { status: response.statusCode! });
    }) as typeof fetch;
    session = new PresenceSession('wss://unused.example.test/ws', (view: PresenceView) => {
      if (phases.at(-1) !== view.phase) phases.push(view.phase);
      if (view.returned) returned.push(view.returned);
      if (notices.at(-1) !== view.notice) notices.push(view.notice);
    }, {
      access: () => readAccess(companionId, request),
      openSocket: () => surface.dial(companionId, { Cookie: cookie() }) as unknown as SatelliteHubWebSocketLike,
      microphoneSupported: false,
      createCapture: () => { throw new Error('no microphone here'); },
      createPlayer: () => ({ open: () => true, play() {}, stop() {}, close() {}, analyser: null }),
    });
    const reaches = (phase: string) => eventually(() => { expect(phases.at(-1)).toBe(phase); }, 8_000);
    return { browser, phases, returned, notices, reaches };
  }

  it('connects where the gateway does not host the PWA', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const page = open(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await page.reaches('here');
    expect(page.phases).toEqual(['connecting', 'here']);
    expect(session!.send('hello')).toBe(true);
    await eventually(() => { expect(turns()).toEqual(['hello']); });
  });

  it('says that an account is linked to no contact here, for as long as that is so', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    surface.contactIds.delete(PERSON_ONE.contactId);
    const page = open(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await page.reaches('here');
    session!.send('hello');
    await eventually(() => { expect(page.notices.at(-1)).toMatch(/not linked to a contact here/u); });
    surface.contactIds.add(PERSON_ONE.contactId);
    session!.send('and now?');
    await eventually(() => { expect(turns()).toEqual(['and now?']); });
    await page.reaches('here');
    expect(page.notices.at(-1)).toBeNull();
    expect(page.phases).not.toContain('lost');
  });

  it('connects a person whose only role is at a companion that is not the default of the PWA', async () => {
    surface = await startCompanionUiSurface({ env: {
      FLEET_SSO_COMPANION_UI_ORIGIN: 'http://companion-ui.internal.test:19200',
      FLEET_SSO_COMPANION_UI_COMPANION_ID: COMPANION_ONE,
    } });
    surface.authority.grant(PERSON_ONE, COMPANION_TWO, 'guest');
    const page = open(COMPANION_TWO, surface.authority.signIn(PERSON_ONE));
    await page.reaches('here');
  });

  it('says so where a person has no role, also when it is taken away', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const token = surface.authority.signIn(PERSON_ONE);
    await open(COMPANION_TWO, token).reaches('no_permission');
    session!.dispose();

    const page = open(COMPANION_ONE, token);
    await page.reaches('here');
    surface.authority.removeCompanion(PERSON_ONE, COMPANION_ONE);
    session!.send('still there?');
    await page.reaches('no_permission');
  });

  it('gives the words back when another tab has renewed the session, and goes on', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const old = surface.authority.signIn(PERSON_ONE);
    const page = open(COMPANION_ONE, old);
    await page.reaches('here');
    page.browser.token = surface.authority.signIn(PERSON_ONE);
    surface.authority.signOut(old);

    session!.send('still me');
    await page.reaches('lost');
    expect(page.returned).toEqual(['still me']);
    await page.reaches('here');
    session!.send('still me');
    await eventually(() => { expect(turns()).toEqual(['still me']); });
  });

  it('says that the person is signed out when that happened in another tab', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const token = surface.authority.signIn(PERSON_ONE);
    const page = open(COMPANION_ONE, token);
    await page.reaches('here');
    surface.authority.signOut(token);
    session!.send('hello?');
    await page.reaches('signed_out');
    expect(page.phases).not.toContain('no_permission');
  });

  it('ends with a clear answer for a role that may look but not talk', async () => {
    surface = await startCompanionUiSurface({
      disabledActionsByRole: { owner: [], admin: [], member: ['companion.interact'], guest: [] },
    });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    const page = open(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await page.reaches('here');
    session!.send('hello?');
    await page.reaches('lost');
    await page.reaches('here');
    session!.send('hello?');
    await page.reaches('no_permission');
    expect(turns()).toEqual([]);
  });

  it('keeps trying while the authority store does not answer', async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    surface.authority.breakDown();
    const page = open(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await page.reaches('lost');
    surface.authority.recover();
    await page.reaches('here');
  });
});
