import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { companionPicturePath } from '../../shared/contracts/companion-pictures.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  PERSON_ONE,
  PERSON_TWO,
  startCompanionUiSurface,
  SURFACE_ADMIN_TOKEN,
  SURFACE_ORIGIN,
  type CompanionUiSurface,
  type CompanionUiSurfaceOptions,
} from './__tests__/companion-ui-surface.js';

const HOST = new URL(SURFACE_ORIGIN).host;
const PROXY = { Host: HOST, 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.10' };
/** More than one frame of the socket can carry. */
const LARGE_PICTURE = 'synthetic image '.repeat(100_000);

describe('The pictures a companion made, at the gateway', () => {
  let surface: CompanionUiSurface;
  let one: string;
  let two: string;

  const start = async (options: CompanionUiSurfaceOptions = {}): Promise<void> => {
    surface = await startCompanionUiSurface({ ...options, env: { FLEET_SSO_TRUST_PROXY: 'true', API_KEY: 'synthetic-api-key-for-surface-tests' } });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
    surface.authority.grant(PERSON_TWO, COMPANION_TWO, 'member');
    one = surface.authority.signIn(PERSON_ONE);
    two = surface.authority.signIn(PERSON_TWO);
  };

  const look = async (path: string, headers: Record<string, string>): Promise<{ status?: number; body: string }> => {
    const [response] = await once(get({
      host: '127.0.0.1', port: surface.port, path, headers: { ...PROXY, ...headers },
    }), 'response') as [IncomingMessage];
    let body = '';
    for await (const piece of response) body += String(piece);
    return { status: response.statusCode, body };
  };
  const as = (token: string) => ({ Cookie: surface.sessionCookie(token) });
  /** A picture made in the conversation of PERSON_ONE with COMPANION_ONE. */
  const madeForOne = async (picture = 'synthetic image'): Promise<string> => await surface.announceArtifact(
    COMPANION_ONE, companionUiThreadChannelId(COMPANION_ONE, PERSON_ONE.principalId), picture,
  );

  beforeEach(async () => { await start(); });
  afterEach(async () => { await surface.close(); });

  it('open for the person they were made with, whatever their size', async () => {
    const path = companionPicturePath(COMPANION_ONE, await madeForOne(LARGE_PICTURE));
    await expect(look(path, as(one))).resolves.toEqual({ status: 200, body: LARGE_PICTURE });
  });

  it('are nothing to anybody else, and nobody learns that there is one', async () => {
    const id = await madeForOne();
    const nothing = await look(companionPicturePath(COMPANION_ONE, 'art-nobody-made'), as(one));
    expect(nothing).toEqual({ status: 404, body: 'Not found' });

    const path = companionPicturePath(COMPANION_ONE, id);
    await expect(look(path, {}), 'not signed in').resolves.toEqual(nothing);
    await expect(look(path, as(two)), 'another person').resolves.toEqual(nothing);
    await expect(look(companionPicturePath(COMPANION_TWO, id), as(two)), 'another companion').resolves.toEqual(nothing);
    surface.authority.grant(PERSON_ONE, COMPANION_TWO, 'member');
    await expect(look(companionPicturePath(COMPANION_TWO, id), as(one)), 'their other companion').resolves.toEqual(nothing);
    // Made where nobody signed in was talking to her.
    const elsewhere = companionPicturePath(COMPANION_ONE, await surface.announceArtifact(COMPANION_ONE, undefined, 'synthetic image'));
    await expect(look(elsewhere, as(one))).resolves.toEqual(nothing);
  });

  it('stay visible exactly as long as the right to see them', async () => {
    const path = companionPicturePath(COMPANION_ONE, await madeForOne());
    await expect(look(path, as(one))).resolves.toMatchObject({ status: 200 });
    // Guests may use her, but not see what she makes.
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'guest');
    await expect(look(path, as(one))).resolves.toMatchObject({ status: 404 });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'member');
    await expect(look(path, as(one))).resolves.toMatchObject({ status: 200 });
    surface.authority.signOut(one);
    await expect(look(path, as(one))).resolves.toMatchObject({ status: 404 });
  });

  it('need both rights, as they do on the socket: to use her, and to see what she makes', async () => {
    for (const action of ['companion.read', 'artifacts.read'] as const) {
      await surface.close();
      await start({ disabledActionsByRole: { owner: [], admin: [], member: [action], guest: [] } });
      const path = companionPicturePath(COMPANION_ONE, await madeForOne());
      await expect(look(path, as(one)), action).resolves.toMatchObject({ status: 404 });
    }
  });

  it('open for the operator, whoever they were made with', async () => {
    const path = companionPicturePath(COMPANION_ONE, await madeForOne());
    for (const headers of [
      { Cookie: `psfn_token=${SURFACE_ADMIN_TOKEN}` },
      { Authorization: `Bearer ${SURFACE_ADMIN_TOKEN}` },
      { Authorization: 'Bearer synthetic-api-key-for-surface-tests' },
    ]) await expect(look(path, headers)).resolves.toEqual({ status: 200, body: 'synthetic image' });
    await expect(look(path, { Authorization: 'Bearer something-else' })).resolves.toMatchObject({ status: 404 });
  });

  it('leave the connection of an older app standing, which asks for them over it', async () => {
    const id = await madeForOne(LARGE_PICTURE);
    const page = await surface.openBrowser(COMPANION_ONE, one);
    await page.configure();
    for (const asked of [id, 'art-nobody-made']) {
      const requestId = page.send('artifacts.read', 'artifact.preview', { id: asked });
      // The answer an older app shows in the place of the picture. It is the same for every id.
      await expect(page.next(frame => (frame.event as { requestId?: string } | undefined)?.requestId === requestId))
        .resolves.toEqual({
          schemaVersion: 1,
          type: 'event',
          event: {
            type: 'artifact.preview.error',
            requestId,
            artifactId: asked,
            message: 'Reload the app to open pictures. This version is out of date.',
          },
        });
    }
    await expect(page.say('still here?')).resolves.toMatchObject({ ok: true });
  });
});
