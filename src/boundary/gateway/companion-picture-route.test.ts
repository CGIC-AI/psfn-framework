import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../channels/api/server.js';
import { CompanionEventRelay } from '../../channels/backplane/companion-relay/relay.js';
import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import type { SessionManager } from '../../core/session/manager.js';
import { avatarManifestPath } from '../../shared/contracts/avatar-manifest.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { companionPicturePath } from '../../shared/contracts/companion-pictures.js';
import { EventBus } from '../../shared/event-bus.js';
import { openFilesBelow } from '../../test-support/open-files.js';
import { CompanionAvatarRoute } from './companion-avatar-route.js';
import { CompanionPictureRoute } from './companion-picture-route.js';
import {
  FleetAuthorizationDeniedError,
  type FleetAuthorizationContext,
} from './fleet-authorization-context.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../shared/logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../shared/logger.js')>();
  return {
    ...original,
    createComponentLogger: (component: string) => {
      const logger = original.createComponentLogger(component);
      return component === 'CompanionPicture' ? { ...logger, warn } : logger;
    },
  };
});

const HERS = '11111111-1111-4111-8111-111111111111';
/** Makes pictures too, but SESSION may not use her. */
const OTHER = '22222222-2222-4222-8222-222222222222';
const PERSON = 'aaaaaaaa-1111-4111-8111-111111111111';
const SOMEBODY_ELSE = 'bbbbbbbb-2222-4222-8222-222222222222';

const HOST = 'companion.example.test';
const ORIGIN = `https://${HOST}`;
const API_KEY = 'api-token-70e9db3a18264cf5b8d10a92';
const ADMIN_TOKEN = 'admin-token-6f82db13a507e9c4b1062ad9';
const SESSION = 'S'.repeat(43);

const PROXY = { 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.10' };
const SIGNED_IN = { ...PROXY, Cookie: `theme=dark; __Host-psfn_session=${SESSION}` };
const OPERATOR = { ...PROXY, Cookie: `psfn_token=${ADMIN_TOKEN}` };
const WITH_KEY = { ...PROXY, Authorization: `Bearer ${API_KEY}` };

const PICTURE = Buffer.from('synthetic picture');
const MINE = 'art-11111111-0000-4000-8000-000000000001';

interface Reply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

describe('companion picture route', () => {
  let root: string;
  let eventBus: EventBus;
  let relay: CompanionEventRelay;
  let route: CompanionPictureRoute;
  let server: ApiServer | undefined;
  let bareServer: Server | undefined;
  let port: number;
  let role: 'member' | 'owner';
  let broker: { resolveAuthorizationContext: ReturnType<typeof vi.fn<(input: unknown) => Promise<FleetAuthorizationContext>>> };

  const fileOf = (id: string, companionId = HERS): string => join(root, companionId, 'images', `${id}.png`);

  /** What a companion's agent does with a picture it has made. */
  const announce = async (
    id = MINE,
    { companionId = HERS, channelId = companionUiThreadChannelId(companionId, PERSON), mediaType = 'image/png', content = PICTURE }: {
      companionId?: string; channelId?: string | undefined; mediaType?: string; content?: Buffer;
    } = {},
  ): Promise<string> => {
    writeFileSync(fileOf(id, companionId), content);
    await eventBus.emit('companion.artifact.created', {
      companionId,
      ...(channelId ? { channelId } : {}),
      payload: {
        id, label: 'Synthetic picture', mediaType, provenance: 'image_generation', createdAt: '2026-07-17T00:00:00.000Z', previewable: true,
      },
      preview: { artifactId: id, localPath: fileOf(id, companionId), mediaType, sizeBytes: content.byteLength },
      timestamp: 0,
    });
    return companionPicturePath(companionId, id);
  };

  const open_ = async (path: string, headers: OutgoingHttpHeaders, method = 'GET'): Promise<IncomingMessage> =>
    await new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, method, path, headers: { Host: HOST, ...headers } }, resolve)
        .on('error', reject)
        .end();
    });

  const ask = async (path: string, headers: OutgoingHttpHeaders = SIGNED_IN, method = 'GET'): Promise<Reply> => {
    const response = await open_(path, headers, method);
    const pieces: Buffer[] = [];
    for await (const piece of response) pieces.push(piece as Buffer);
    const { date: _date, ...rest } = response.headers;
    return { status: response.statusCode, headers: rest, body: Buffer.concat(pieces) };
  };

  const start = async (options: Partial<ConstructorParameters<typeof CompanionPictureRoute>[0]>): Promise<void> => {
    await server?.stop();
    route = new CompanionPictureRoute({ canonicalOrigin: ORIGIN, relay, ...options });
    server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      companionId: HERS,
      agentLoop: { handleMessage: vi.fn() } as unknown as SubstrateAgent,
      eventBus: new EventBus(),
      sessionManager: { recordAssistantMessage: vi.fn() } as unknown as SessionManager,
      apiKey: API_KEY,
      adminToken: ADMIN_TOKEN,
      companionPictures: route,
      companionAvatars: new CompanionAvatarRoute({ canonicalOrigin: ORIGIN, companions: [], ...options }),
    });
    await server.start();
    port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port;
  };

  /** A gateway as it is with fleet sign-in, unless the deployment took something away from a role. */
  const startWithFleet = async (disabled: Partial<Record<string, string[]>> = {}): Promise<void> => await start({
    adminToken: ADMIN_TOKEN,
    operatorKeys: [ADMIN_TOKEN, API_KEY],
    fleet: { broker, trustProxy: true },
    disabledActionsByRole: { owner: [], admin: [], member: [], guest: [], ...disabled } as NonNullable<
      ConstructorParameters<typeof CompanionPictureRoute>[0]['disabledActionsByRole']
    >,
  });

  beforeEach(async () => {
    warn.mockClear();
    role = 'member';
    root = mkdtempSync(join(tmpdir(), 'psfn-pictures-'));
    for (const companionId of [HERS, OTHER]) mkdirSync(join(root, companionId, 'images'), { recursive: true });
    eventBus = new EventBus();
    relay = new CompanionEventRelay({
      eventBus,
      previewRootByCompanionId: { [HERS]: join(root, HERS), [OTHER]: join(root, OTHER) },
    });
    broker = {
      resolveAuthorizationContext: vi.fn(async (input: unknown) => {
        const { sessionToken, companionId, action } = input as Record<string, string>;
        if (sessionToken !== SESSION || companionId !== HERS) {
          throw new FleetAuthorizationDeniedError('companion_absent');
        }
        return { companionId, principalId: PERSON, operator: { role }, authorization: { action } } as unknown as FleetAuthorizationContext;
      }),
    };
    await startWithFleet();
  });

  afterEach(async () => {
    // Served, refused or broken off: no request leaves a file open.
    await vi.waitFor(() => { expect(openFilesBelow(root)).toBe(0); });
    relay.stop();
    await server?.stop();
    server = undefined;
    await new Promise<void>(resolve => bareServer ? bareServer.close(() => resolve()) : resolve());
    bareServer = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  /** What everybody gets who gets nothing. */
  const expectNothing = async (...request: Parameters<typeof ask>): Promise<void> => {
    expect(await ask(...request)).toEqual({
      status: 404,
      headers: {
        'cache-control': 'no-store',
        'connection': 'keep-alive',
        'content-length': '9',
        'content-type': 'text/plain; charset=utf-8',
        'cross-origin-resource-policy': 'same-origin',
        'keep-alive': 'timeout=5',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      },
      body: Buffer.from('Not found'),
    });
  };

  describe('for somebody who may see it', () => {
    it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])('serves a picture as the %s it was announced as, for good', async (mediaType) => {
      const reply = await ask(await announce(MINE, { mediaType }));

      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(PICTURE);
      expect(reply.headers).toMatchObject({
        'accept-ranges': 'none',
        'cache-control': 'private, max-age=31536000, immutable',
        'content-type': mediaType,
        'content-length': String(PICTURE.byteLength),
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        etag: `"${MINE}"`,
        // Who has signed out, or signed in as somebody else, must not get it out of the browser's cache.
        vary: 'Cookie',
      });
      expect(reply.headers).not.toHaveProperty('access-control-allow-origin');
    });

    it('serves a picture under every id that her socket took, and none under another', async () => {
      const id = 'Made.by_her:1-2';
      expect(await ask(await announce(id))).toMatchObject({ status: 200, headers: { etag: `"${id}"` }, body: PICTURE });
      for (const other of ['made by her', 'gemacht-für-dich', 'made?by=her', '"made"']) await expectNothing(await announce(other));
      expect(warn).not.toHaveBeenCalled();
    });

    it('answers HEAD with the headers of GET and no body', async () => {
      const path = await announce();
      expect(await ask(path, SIGNED_IN, 'HEAD')).toEqual({ ...await ask(path), body: Buffer.alloc(0) });
    });

    it('answers a browser that has it already without a byte of it', async () => {
      const reply = await ask(await announce(), { ...SIGNED_IN, 'If-None-Match': `"${MINE}"` });
      expect(reply).toMatchObject({ status: 304, headers: { etag: `"${MINE}"`, vary: 'Cookie' } });
      expect(reply.body).toHaveLength(0);
    });

    it('asks once per request whether this person may see what she makes', async () => {
      await ask(await announce());
      expect(broker.resolveAuthorizationContext).toHaveBeenCalledExactlyOnceWith({
        sessionToken: SESSION,
        audience: 'fleet',
        companionId: HERS,
        action: 'artifacts.read',
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      });
    });

    it('lets the operator see every picture, with fleet sign-in and without', async () => {
      const paths = [
        await announce(),
        await announce('art-other', { companionId: OTHER }),
        await announce('art-elsewhere', { channelId: 'telegram:1' }),
      ];
      for (const headers of [OPERATOR, WITH_KEY, { ...PROXY, Authorization: `Bearer ${ADMIN_TOKEN}` }]) {
        for (const path of paths) expect(await ask(path, headers)).toMatchObject({ status: 200 });
      }
      expect(broker.resolveAuthorizationContext).not.toHaveBeenCalled();

      await start({ adminToken: ADMIN_TOKEN, operatorKeys: [API_KEY] });
      expect(await ask(paths[0]!, { Cookie: OPERATOR.Cookie })).toMatchObject({ status: 200 });
      expect(await ask(paths[0]!, { Authorization: WITH_KEY.Authorization })).toMatchObject({ status: 200 });
      // Without fleet sign-in a session cookie is nothing.
      await expectNothing(paths[0]!, SIGNED_IN);
    });

    it('reads it piece by piece, and stops when the browser goes away', async () => {
      const content = Buffer.alloc(48 * 1024 * 1024, 'more than the sockets between us can swallow');
      const path = await announce(MINE, { content });
      const handle = vi.spyOn(route, 'handle');
      const probe = await open(fileOf(MINE));
      const reads = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, 'read');
      await probe.close();
      try {
        const response = await open_(path, SIGNED_IN);
        expect(openFilesBelow(root)).toBe(1);
        response.destroy();
        await Promise.all(handle.mock.results.map(result => result.value as Promise<void>));
        const sizes = reads.mock.calls.map(([options]) => (options as unknown as { buffer: Buffer }).buffer.byteLength);
        expect(Math.max(...sizes)).toBe(64 * 1024);
        expect(sizes.length).toBeLessThan(content.byteLength / (64 * 1024));
      } finally {
        reads.mockRestore();
      }
      expect(openFilesBelow(root)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('gives everybody else the same nothing', () => {
    const PATH = companionPicturePath(HERS, MINE);

    beforeEach(async () => {
      await announce();
      await announce('art-theirs', { channelId: companionUiThreadChannelId(HERS, SOMEBODY_ELSE) });
      await announce('art-telegram', { channelId: 'telegram:1' });
      await announce('art-nowhere', { channelId: '' });
      await announce('art-other', { companionId: OTHER });
    });

    it.each([
      ['signed out', PATH, PROXY],
      ['with a session that has ended', PATH, { ...PROXY, Cookie: `__Host-psfn_session=${'x'.repeat(43)}` }],
      ['with two session cookies', PATH, {
        ...PROXY, Cookie: `__Host-psfn_session=${SESSION}; __Host-psfn_session=${SESSION}`,
      }],
      ['with a wrong operator cookie', PATH, { ...PROXY, Cookie: 'psfn_token=wrong' }],
      ['with an empty operator cookie', PATH, { ...PROXY, Cookie: 'psfn_token=' }],
      ['with a key that opens the socket, as a cookie', PATH, { ...PROXY, Cookie: `psfn_token=${API_KEY}` }],
      ['with a wrong bearer', PATH, { ...PROXY, Authorization: 'Bearer wrong' }],
      ['with an empty bearer', PATH, { ...PROXY, Authorization: 'Bearer ' }],
      ['with the session as a bearer', PATH, { ...PROXY, Authorization: `Bearer ${SESSION}` }],
      ['for a picture made with somebody else', companionPicturePath(HERS, 'art-theirs'), SIGNED_IN],
      ['for a picture made in another channel', companionPicturePath(HERS, 'art-telegram'), SIGNED_IN],
      ['for a picture made in no channel', companionPicturePath(HERS, 'art-nowhere'), SIGNED_IN],
      ['for a picture nobody made', companionPicturePath(HERS, 'art-nobody-made'), SIGNED_IN],
      ['for a picture nobody made, as the operator', companionPicturePath(HERS, 'art-nobody-made'), OPERATOR],
      ['for a picture of somebody else\'s companion', companionPicturePath(OTHER, 'art-other'), SIGNED_IN],
      ['for a picture of another companion under her name', companionPicturePath(HERS, 'art-other'), SIGNED_IN],
      ['for a picture of another companion under her name, as the operator', companionPicturePath(HERS, 'art-other'), OPERATOR],
      ['for all pictures', `/v1/companions/${HERS}/pictures/`, SIGNED_IN],
      ['for the folder', `/v1/companions/${HERS}/pictures`, SIGNED_IN],
      ['with a query', `${PATH}?v=1`, SIGNED_IN],
      ['with something after the id', `${PATH}/x`, SIGNED_IN],
      ['with the id in capitals', PATH.replace('art-', 'ART-'), SIGNED_IN],
      ['for a file by its name', `/v1/companions/${HERS}/pictures/${MINE}.png`, SIGNED_IN],
      ['from another site', PATH, { ...SIGNED_IN, Origin: 'https://elsewhere.example.test' }],
      ['from another site that sends no origin', PATH, { ...SIGNED_IN, 'Sec-Fetch-Site': 'cross-site' }],
      ['from another site, with a key', PATH, { ...WITH_KEY, Origin: 'https://elsewhere.example.test' }],
      ['for another host', PATH, { ...SIGNED_IN, Host: 'elsewhere.example.test' }],
      ['past the trusted proxy', PATH, { Cookie: SIGNED_IN.Cookie }],
      ['past the trusted proxy, with a key', PATH, { Authorization: WITH_KEY.Authorization }],
    ])('%s', async (_name, path, headers) => {
      await expectNothing(path, headers);
      // Nor does a copy in somebody's browser tell that there is one.
      await expectNothing(path, { ...headers, 'If-None-Match': `*, "${MINE}"` });
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('with %s', async (method) => {
      await expectNothing(PATH, SIGNED_IN, method);
    });

    it.each(['member', 'owner'] as const)('as a %s who may not use her here, or not see what she makes', async (who) => {
      role = who;
      expect(await ask(PATH)).toMatchObject({ status: 200 });
      await startWithFleet({ [who]: ['companion.read'] });
      await expectNothing(PATH);
      broker.resolveAuthorizationContext.mockRejectedValueOnce(new FleetAuthorizationDeniedError('role_insufficient'));
      await startWithFleet();
      await expectNothing(PATH);
      expect(warn).not.toHaveBeenCalled();
    });

    it('when nobody has told it what a role may not do', async () => {
      await start({ fleet: { broker, trustProxy: true } });
      await expectNothing(PATH);
    });

    it('when the broker answers for another companion or cannot answer', async () => {
      broker.resolveAuthorizationContext.mockResolvedValueOnce({
        companionId: OTHER, principalId: PERSON, operator: { role }, authorization: { action: 'artifacts.read' },
      } as unknown as FleetAuthorizationContext);
      await expectNothing(PATH);
      broker.resolveAuthorizationContext.mockResolvedValueOnce({
        companionId: HERS, principalId: PERSON, operator: { role }, authorization: { action: 'companion.read' },
      } as unknown as FleetAuthorizationContext);
      await expectNothing(PATH);
      expect(warn).not.toHaveBeenCalled();

      broker.resolveAuthorizationContext.mockRejectedValueOnce(new Error('database is away'));
      await expectNothing(PATH);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Picture request could not be authorized', {
        companionId: HERS, reason: 'database is away',
      });
    });

    it('asks who it is before it looks whether there is a picture', async () => {
      const lookUp = vi.spyOn(relay, 'getPreviewSource');
      await expectNothing(PATH, PROXY);
      await expectNothing(companionPicturePath(OTHER, 'art-other'), SIGNED_IN);
      expect(lookUp).not.toHaveBeenCalled();
    });

    it('leaves the other addresses of a companion to the route of her avatar', async () => {
      const handle = vi.spyOn(route, 'handle');
      await expectNothing(avatarManifestPath(HERS), SIGNED_IN);
      expect(handle).not.toHaveBeenCalled();
    });
  });

  describe('serves only the file that was announced', () => {
    it.each([
      '../../secret.png',
      '..%2f..%2fsecret.png',
      '%2e%2e/%2e%2e/secret.png',
      '..%5csecret.png',
      '%00',
      '//etc/passwd',
      MINE.replace('art-', 'art%2d'),
    ])('and for the URL …/pictures/%s none', async (end) => {
      await announce();
      writeFileSync(join(root, HERS, 'secret.png'), 'secret');
      // Our listener may refuse such a target before any route sees it. The route does not count on that.
      bareServer = createServer((request, response) => { void route.handle(request, response); });
      await new Promise<void>(resolve => { bareServer!.listen(0, '127.0.0.1', resolve); });
      port = (bareServer.address() as AddressInfo).port;
      await expectNothing(`/v1/companions/${HERS}/pictures/${end}`);
      await expectNothing(`/v1/companions/${HERS}/pictures/${end}`, OPERATOR);
    });

    it.each<[string, () => void, string]>([
      ['a picture of the same size in its place', () => {
        writeFileSync(`${fileOf(MINE)}.new`, 'synthetic PICTURE');
        renameSync(`${fileOf(MINE)}.new`, fileOf(MINE));
      }, 'it is not the one that was announced'],
      ['other content', () => {
        const { mtimeMs } = statSync(fileOf(MINE));
        writeFileSync(fileOf(MINE), 'synthetic PICTURE');
        utimesSync(fileOf(MINE), new Date(), new Date(mtimeMs + 1_000));
      }, 'it is not the one that was announced'],
      ['a link to it', () => {
        renameSync(fileOf(MINE), `${fileOf(MINE)}.kept`);
        symlinkSync(`${fileOf(MINE)}.kept`, fileOf(MINE));
      }, 'ELOOP'],
      ['a link to its folder', () => {
        renameSync(join(root, HERS, 'images'), join(root, HERS, 'kept'));
        symlinkSync(join(root, HERS, 'kept'), join(root, HERS, 'images'));
      }, 'it is not the one that was announced'],
      ['the folder of another companion', () => {
        writeFileSync(fileOf(MINE, OTHER), PICTURE);
        rmSync(join(root, HERS, 'images'), { recursive: true });
        symlinkSync(join(root, OTHER, 'images'), join(root, HERS, 'images'));
      }, 'Contained file source resolves outside its authenticated root'],
      ['nothing', () => { unlinkSync(fileOf(MINE)); }, 'ENOENT'],
    ])('and not %s', async (_name, change, reason) => {
      const path = await announce();
      expect(await ask(path)).toMatchObject({ status: 200 });
      change();
      await expectNothing(path);
      await expectNothing(path, { ...SIGNED_IN, 'If-None-Match': `"${MINE}"` });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenLastCalledWith('Picture request failed', {
        companionId: HERS, reason: `artifact preview: ${reason}`,
      });
    });

    it('and breaks off when it is written to while it is being sent', async () => {
      const response = await open_(await announce(MINE, { content: Buffer.alloc(48 * 1024 * 1024, 'synthetic') }), SIGNED_IN);
      expect(response.statusCode).toBe(200);
      const file = await open(fileOf(MINE), 'r+');
      await file.write(Buffer.from('changed'), 0, 7, 40 * 1024 * 1024);
      await file.close();
      await expect((async () => {
        for await (const _piece of response) { /* until it ends */ }
      })()).rejects.toThrow('aborted');
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledExactlyOnceWith('Picture request failed', {
          companionId: HERS, reason: 'it changed while it was being read',
        });
      });
    });

    it.each(['text/html', 'image/svg+xml', 'application/javascript'])('and none that a browser would run, such as %s', async (mediaType) => {
      const path = await announce(MINE, { mediaType, content: Buffer.from('<script>alert(1)</script>') });
      await expectNothing(path);
      await expectNothing(path, OPERATOR);
    });
  });
});
