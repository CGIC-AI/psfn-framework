import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPANION_ONE,
  PERSON_ONE,
  startCompanionUiSurface,
  SURFACE_ADMIN_TOKEN,
  SURFACE_ORIGIN,
  type CompanionUiSurface,
  type CompanionUiSurfaceOptions,
} from './__tests__/companion-ui-surface.js';

describe('The Companion UI socket beside a Satellite Hub', () => {
  let surface: CompanionUiSurface;

  async function start(options: CompanionUiSurfaceOptions = {}): Promise<string> {
    surface = await startCompanionUiSurface(options);
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    return surface.authority.signIn(PERSON_ONE);
  }

  afterEach(async () => { await surface.close(); });

  async function post(
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number | undefined; body: unknown }> {
    const request = httpRequest({
      host: '127.0.0.1', port: surface.port, method: 'POST', path,
      headers: { Host: new URL(SURFACE_ORIGIN).host, 'Content-Type': 'application/json', ...headers },
    });
    request.end(JSON.stringify(body));
    const [response] = await once(request, 'response') as [IncomingMessage];
    let text = '';
    for await (const chunk of response) text += String(chunk);
    return { status: response.statusCode, body: JSON.parse(text) as unknown };
  }

  async function servesBrowserAndKey(token: string): Promise<void> {
    const browser = await surface.openBrowser(COMPANION_ONE, token);
    await expect(browser.configure('thread.history.v1')).resolves.toMatchObject({ device: { id: 'browser' } });
    await expect(browser.say('from the browser')).resolves.toMatchObject({
      ok: true, result: { content: 'Reply to: from the browser' },
    });
    const owner = await surface.openKey(COMPANION_ONE);
    await expect(owner.configure()).resolves.toMatchObject({ device: { id: 'operator-key' } });
    await expect(owner.say('from the key')).resolves.toMatchObject({
      ok: true, result: { content: 'Reply to: from the key' },
    });
  }

  it('serves a signed-in browser and an operator key where nothing of a Hub is configured', async () => {
    await servesBrowserAndKey(await start());
  });

  it('serves both beside a Hub that speaks for devices, and the device still gets its answer', async () => {
    await servesBrowserAndKey(await start({ hub: true }));

    await expect(post('/v1/chat/completions', surface.hubHeaders(), {
      model: 'companion', messages: [{ role: 'user', content: 'from the display' }],
    })).resolves.toMatchObject({
      status: 200, body: { choices: [{ message: { content: 'Reply to: from the display' } }] },
    });
    const { turns } = surface.agent(COMPANION_ONE);
    expect(turns.at(-1)).toMatchObject({
      authorId: 'hub-device-guest:display',
      channelId: expect.stringMatching(/^hub-device:[0-9a-f]{64}$/u),
    });
    expect(new Set(turns.map(turn => turn.channelId)).size, 'three conversations').toBe(3);
  });

  describe.each([
    ['without a Hub', false],
    ['beside a Hub for devices', true],
  ])('%s', (_where, hub) => {
    const claims = (): Record<string, string> => {
      const { Authorization: _key, ...headers } = surface.hubHeaders();
      return headers;
    };
    const satelliteKey = () => ({ Authorization: surface.hubHeaders().Authorization! });

    it.each<readonly [string, (token: string) => Record<string, string>]>([
      ['a Hub with a person\'s session', token => ({
        ...surface.hubHeaders(), Cookie: surface.sessionCookie(token),
      })],
      ['a Hub with a guest', () => surface.hubHeaders()],
      ['a satellite key alone', satelliteKey],
      ['a satellite key beside a person\'s session', token => ({
        ...satelliteKey(), Cookie: surface.sessionCookie(token),
      })],
      ['a person\'s session with a Hub\'s claims', token => ({
        ...claims(), Cookie: surface.sessionCookie(token),
      })],
      ['an operator key with a Hub\'s claims', () => ({
        ...claims(), Authorization: `Bearer ${SURFACE_ADMIN_TOKEN}`,
      })],
      ['an administrator cookie with a Hub\'s claims', () => ({
        ...claims(), Cookie: `psfn_token=${SURFACE_ADMIN_TOKEN}`,
      })],
      ['nobody at all', () => ({})],
    ])('refuses %s', async (_who, headers) => {
      const token = await start({ hub });
      await expect(surface.upgrade(COMPANION_ONE, headers(token))).resolves.toBe(403);
      expect(surface.authority.resolved, 'refused before any authority lookup').toEqual([]);
    });
  });

  it('ignores what a deployment may still set for browsers behind a Hub', async () => {
    let asked = 0;
    const formerHub = createServer((_request, response) => { asked += 1; response.writeHead(404).end(); });
    formerHub.on('upgrade', (_request, socket) => { asked += 1; socket.destroy(); });
    await once(formerHub.listen(0, '127.0.0.1'), 'listening');
    try {
      const token = await start({
        hub: true,
        env: {
          FLEET_SSO_COMPANION_UI_ORIGIN: 'http://companion-ui.internal.test:19200',
          FLEET_SSO_COMPANION_UI_COMPANION_ID: COMPANION_ONE,
          FLEET_SSO_COMPANION_UI_GUEST_MODE: 'neither disabled nor explicit',
          FLEET_SSO_COMPANION_UI_HUB_ORIGIN: `http://127.0.0.1:${(formerHub.address() as AddressInfo).port}`,
        },
      });
      await servesBrowserAndKey(token);
      await expect(surface.upgrade(COMPANION_ONE, {}), 'a guest').resolves.toBe(403);
      expect(asked).toBe(0);
    } finally {
      formerHub.close();
    }
  });

  // A Hub from before this change posts here for every spoken sentence of a
  // device. It logs any refusal and goes on; the device already has its audio.
  it('has no route for device audio on its way to a browser', async () => {
    await start({ hub: true });
    const frame = { type: 'text', data: 'audio-init' };
    await expect(post('/v1/companion/audio-output', surface.hubHeaders(), frame)).resolves.toMatchObject({
      status: 403, body: { error: { type: 'satellite_scoped_principal_not_allowed' } },
    });
    await expect(post('/v1/companion/audio-output', { Authorization: `Bearer ${SURFACE_ADMIN_TOKEN}` }, frame))
      .resolves.toMatchObject({ status: 404, body: { error: { type: 'not_found' } } });
  });

  it('does not start where one key is both the operator\'s and a satellite\'s', async () => {
    await start();
    const satelliteKey = surface.hubHeaders().Authorization!.replace('Bearer ', '');
    await expect(startCompanionUiSurface({ hub: true, env: { API_KEY: satelliteKey } }))
      .rejects.toThrow('API_SATELLITE_KEYS entries must not reuse API_KEY or ADMIN_TOKEN');
  });
});
