import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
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
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ApiServer } from '../../channels/api/server.js';
import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import type { SessionManager } from '../../core/session/manager.js';
import { avatarFilePath, avatarManifestPath } from '../../shared/contracts/avatar-manifest.js';
import { EventBus } from '../../shared/event-bus.js';
import { CompanionAvatarRoute } from './companion-avatar-route.js';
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
      return component === 'CompanionAvatar' ? { ...logger, warn } : logger;
    },
  };
});

const HERS = '11111111-1111-4111-8111-111111111111';
/** Has an avatar too, but SESSION may not use her. */
const OTHER = '22222222-2222-4222-8222-222222222222';
/** SESSION may use her, but the operator has not given her an avatar. */
const WITHOUT_AVATAR = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';

const HOST = 'companion.example.test';
const ORIGIN = `https://${HOST}`;
const API_KEY = 'api-token-70e9db3a18264cf5b8d10a92';
const ADMIN_TOKEN = 'admin-token-6f82db13a507e9c4b1062ad9';
const SESSION = 'S'.repeat(43);

const PROXY = { 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.10' };
const SIGNED_IN = { ...PROXY, Cookie: `theme=dark; __Host-psfn_session=${SESSION}` };
const OPERATOR = { ...PROXY, Cookie: `psfn_token=${ADMIN_TOKEN}` };

const MODEL = Buffer.from('glTF synthetic model');
const MOTION = Buffer.from('glTF synthetic motion');

function sha256Of(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function manifestOf(changes: { model?: Record<string, unknown>; motion?: Record<string, unknown> } = {}) {
  return {
    schema: 'psfn.avatar/1',
    name: 'Test figure',
    models: [{
      id: 'desk',
      file: 'models/desk.vrm',
      sha256: sha256Of(MODEL),
      bytes: MODEL.byteLength,
      deviceClass: 'desktop',
      materialRoles: { Body: 'skin' },
      ...changes.model,
    }],
    motions: [{
      id: 'glad',
      kind: 'mood',
      expression: 'joy',
      loop: true,
      file: 'motions/glad.vrma',
      sha256: sha256Of(MOTION),
      bytes: MOTION.byteLength,
      ...changes.motion,
    }],
  };
}

interface Reply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

describe('companion avatar route', () => {
  let root: string;
  let route: CompanionAvatarRoute;
  let server: ApiServer | undefined;
  let bareServer: Server | undefined;
  let port: number;
  let broker: { resolveAuthorizationContext: ReturnType<typeof vi.fn<(input: unknown) => Promise<FleetAuthorizationContext>>> };

  const avatarPath = (companionId: string, ...names: string[]) => join(root, companionId, 'avatar', ...names);

  const put = (path: string, content: Buffer | string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  const putManifest = (manifest: unknown, companionId = HERS): void => {
    put(avatarPath(companionId, 'manifest.json'), JSON.stringify(manifest));
  };

  /** Files of the companions this process holds open. */
  const openFiles = (): number => readdirSync('/proc/self/fd').filter((descriptor) => {
    try {
      return readlinkSync(`/proc/self/fd/${descriptor}`).startsWith(root);
    } catch {
      return false;
    }
  }).length;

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

  const start = async (options: Partial<ConstructorParameters<typeof CompanionAvatarRoute>[0]>): Promise<void> => {
    await server?.stop();
    route = new CompanionAvatarRoute({
      canonicalOrigin: ORIGIN,
      companions: [HERS, OTHER, WITHOUT_AVATAR]
        .map(companionId => ({ companionId, companionDataDir: join(root, companionId) })),
      ...options,
    });
    server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      companionId: HERS,
      agentLoop: { handleMessage: vi.fn() } as unknown as SubstrateAgent,
      eventBus: new EventBus(),
      sessionManager: { recordAssistantMessage: vi.fn() } as unknown as SessionManager,
      apiKey: API_KEY,
      adminToken: ADMIN_TOKEN,
      companionAvatars: route,
    });
    await server.start();
    port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port;
  };

  beforeEach(async () => {
    warn.mockClear();
    root = mkdtempSync(join(tmpdir(), 'psfn-avatar-'));
    for (const companionId of [HERS, OTHER]) {
      put(avatarPath(companionId, 'models', 'desk.vrm'), MODEL);
      put(avatarPath(companionId, 'motions', 'glad.vrma'), MOTION);
      putManifest(manifestOf(), companionId);
    }
    mkdirSync(join(root, WITHOUT_AVATAR));
    broker = {
      resolveAuthorizationContext: vi.fn(async (input: unknown) => {
        const { sessionToken, companionId, action } = input as Record<string, string>;
        if (sessionToken !== SESSION || (companionId !== HERS && companionId !== WITHOUT_AVATAR)) {
          throw new FleetAuthorizationDeniedError('companion_absent');
        }
        return { companionId, authorization: { action } } as unknown as FleetAuthorizationContext;
      }),
    };
    await start({ adminToken: ADMIN_TOKEN, fleet: { broker, trustProxy: true } });
  });

  afterEach(async () => {
    vi.useRealTimers();
    // Served, refused or broken off: no request leaves a file open.
    await vi.waitFor(() => { expect(openFiles()).toBe(0); });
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

  describe('for a caller who may use her', () => {
    it('serves the manifest without file names, to be asked for again every time', async () => {
      const reply = await ask(avatarManifestPath(HERS));

      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body.toString('utf8'))).toEqual({
        schema: 'psfn.avatar/1',
        name: 'Test figure',
        models: [{
          id: 'desk', sha256: sha256Of(MODEL), bytes: MODEL.byteLength, deviceClass: 'desktop', materialRoles: { Body: 'skin' },
        }],
        motions: [{
          id: 'glad', sha256: sha256Of(MOTION), bytes: MOTION.byteLength, kind: 'mood', expression: 'joy', loop: true,
        }],
      });
      expect(reply.body.toString('utf8')).not.toMatch(/\.vrm|\.vrma|models\/|motions\/|psfn-avatar-/u);
      expect(reply.headers).toMatchObject({
        'cache-control': 'private, no-cache',
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(reply.body.byteLength),
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        etag: `"${sha256Of(reply.body)}"`,
      });
      expect(reply.headers).not.toHaveProperty('access-control-allow-origin');
    });

    it.each([
      ['model', MODEL],
      ['motion', MOTION],
    ])('serves a %s by its hash and lets the browser keep it', async (_name, content) => {
      const reply = await ask(avatarFilePath(HERS, sha256Of(content)));

      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(content);
      expect(reply.headers).toMatchObject({
        'accept-ranges': 'none',
        'cache-control': 'private, max-age=31536000, immutable',
        'content-type': 'model/gltf-binary',
        'content-length': String(content.byteLength),
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        etag: `"${sha256Of(content)}"`,
      });
      expect(reply.headers).not.toHaveProperty('access-control-allow-origin');
    });

    it.each([
      ['manifest', avatarManifestPath(HERS)],
      ['file', avatarFilePath(HERS, sha256Of(MODEL))],
    ])('answers HEAD for a %s with the headers of GET and no body', async (_name, path) => {
      const full = await ask(path);
      expect(await ask(path, SIGNED_IN, 'HEAD')).toEqual({ ...full, body: Buffer.alloc(0) });
    });

    it.each([
      ['manifest', avatarManifestPath(HERS)],
      ['file', avatarFilePath(HERS, sha256Of(MODEL))],
    ])('answers a matching ETag of a %s with 304', async (_name, path) => {
      const { headers: { etag } } = await ask(path);
      const reply = await ask(path, { ...SIGNED_IN, 'If-None-Match': etag });

      expect(reply).toMatchObject({ status: 304, headers: { etag } });
      expect(reply.body).toHaveLength(0);
      expect(reply.headers).not.toHaveProperty('content-type');
    });

    it('gives the manifest another ETag as soon as the operator changes it', async () => {
      const { headers: { etag } } = await ask(avatarManifestPath(HERS));
      putManifest({ ...manifestOf(), name: 'Another figure' });

      const reply = await ask(avatarManifestPath(HERS), { ...SIGNED_IN, 'If-None-Match': etag });
      expect(reply.status).toBe(200);
      expect(reply.headers.etag).not.toBe(etag);
    });

    it('accepts the ADMIN_TOKEN cookie for every companion, with fleet sign-in and without', async () => {
      for (const companionId of [HERS, OTHER]) {
        expect(await ask(avatarManifestPath(companionId), OPERATOR)).toMatchObject({ status: 200 });
      }
      expect(broker.resolveAuthorizationContext).not.toHaveBeenCalled();

      await start({ adminToken: ADMIN_TOKEN });
      const headers = { Cookie: OPERATOR.Cookie, 'Sec-Fetch-Site': 'same-origin' };
      expect(await ask(avatarManifestPath(HERS), headers)).toMatchObject({ status: 200 });
      expect(await ask(avatarFilePath(HERS, sha256Of(MODEL)), headers)).toMatchObject({ status: 200, body: MODEL });
      // Without fleet sign-in a session cookie is nothing, and the origin counts as much.
      await expectNothing(avatarManifestPath(HERS), SIGNED_IN);
      await expectNothing(avatarManifestPath(HERS), { ...headers, Host: 'elsewhere.example.test' });
      await expectNothing(avatarManifestPath(HERS), { ...headers, 'Sec-Fetch-Site': 'same-site' });
      await expectNothing(avatarManifestPath(HERS), { ...headers, Origin: 'http://companion.example.test' });
    });

    it('asks the broker for exactly the right to read this companion', async () => {
      await ask(avatarManifestPath(HERS));
      expect(broker.resolveAuthorizationContext).toHaveBeenCalledExactlyOnceWith({
        sessionToken: SESSION,
        audience: 'fleet',
        companionId: HERS,
        action: 'companion.read',
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      });
    });
  });

  describe('gives everybody else the same nothing', () => {
    const MANIFEST = avatarManifestPath(HERS);
    const FILE = avatarFilePath(HERS, sha256Of(MODEL));

    it.each([
      ['signed out', MANIFEST, PROXY],
      ['signed out, for a file whose hash is known', FILE, PROXY],
      ['with a session that has ended', MANIFEST, { ...PROXY, Cookie: `__Host-psfn_session=${'x'.repeat(43)}` }],
      ['with two session cookies', MANIFEST, {
        ...PROXY, Cookie: `__Host-psfn_session=${SESSION}; __Host-psfn_session=${SESSION}`,
      }],
      ['with a wrong operator cookie', MANIFEST, { ...PROXY, Cookie: 'psfn_token=wrong' }],
      ['with an empty operator cookie', MANIFEST, { ...PROXY, Cookie: 'psfn_token=' }],
      ['with cookies that cannot be decoded', MANIFEST, {
        ...PROXY, Cookie: 'psfn_token=%E0%A4%A; __Host-psfn_session=%zz; =; ;%',
      }],
      ['with the operator token as a bearer', MANIFEST, { ...PROXY, Authorization: `Bearer ${ADMIN_TOKEN}` }],
      ['with the API key as a bearer', MANIFEST, { ...PROXY, Authorization: `Bearer ${API_KEY}` }],
      ['for a companion of somebody else', avatarManifestPath(OTHER), SIGNED_IN],
      ['for a file of somebody else\'s companion', avatarFilePath(OTHER, sha256Of(MODEL)), SIGNED_IN],
      ['for a companion that does not exist', avatarManifestPath(UNKNOWN), SIGNED_IN],
      ['for a companion that does not exist, as the operator', avatarManifestPath(UNKNOWN), OPERATOR],
      ['for a companion without an avatar', avatarManifestPath(WITHOUT_AVATAR), SIGNED_IN],
      ['for a file of a companion without an avatar', avatarFilePath(WITHOUT_AVATAR, sha256Of(MODEL)), SIGNED_IN],
      ['for a hash the manifest does not list', avatarFilePath(HERS, 'f'.repeat(64)), SIGNED_IN],
      ['for a hash in capitals', avatarFilePath(HERS, sha256Of(MODEL).toUpperCase()), SIGNED_IN],
      ['for a file by its name', `/v1/companions/${HERS}/avatar/files/models/desk.vrm`, SIGNED_IN],
      ['for the folder', `/v1/companions/${HERS}/avatar`, SIGNED_IN],
      ['for all files', `/v1/companions/${HERS}/avatar/files/`, SIGNED_IN],
      ['with a query', `${MANIFEST}?v=1`, SIGNED_IN],
      ['with something after the hash', `${FILE}/x`, SIGNED_IN],
      ['for another path of hers', `/v1/companions/${HERS}/companion.json`, SIGNED_IN],
      ['for no companion', '/v1/companions/', SIGNED_IN],
      ['from another site', MANIFEST, { ...SIGNED_IN, Origin: 'https://elsewhere.example.test' }],
      ['from another site that sends no origin', MANIFEST, { ...SIGNED_IN, 'Sec-Fetch-Site': 'cross-site' }],
      ['from a sibling site', MANIFEST, { ...SIGNED_IN, 'Sec-Fetch-Site': 'same-site' }],
      ['for another host', MANIFEST, { ...SIGNED_IN, Host: 'elsewhere.example.test' }],
      ['past the trusted proxy', MANIFEST, { Cookie: SIGNED_IN.Cookie }],
    ])('%s', async (_name, path, headers) => {
      await expectNothing(path, headers);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('with %s', async (method) => {
      await expectNothing(MANIFEST, SIGNED_IN, method);
      await expectNothing(FILE, SIGNED_IN, method);
    });

    it('to HEAD, without the body', async () => {
      const refused = await ask(FILE, PROXY, 'HEAD');
      expect(refused).toMatchObject({ status: 404, headers: { 'content-length': '9' } });
      expect(refused.body).toHaveLength(0);
    });

    it('when the broker answers for another companion or cannot answer', async () => {
      broker.resolveAuthorizationContext.mockResolvedValueOnce({
        companionId: OTHER, authorization: { action: 'companion.read' },
      } as unknown as FleetAuthorizationContext);
      await expectNothing(MANIFEST);
      broker.resolveAuthorizationContext.mockResolvedValueOnce({
        companionId: HERS, authorization: { action: 'models.read' },
      } as unknown as FleetAuthorizationContext);
      await expectNothing(MANIFEST);
      expect(warn).not.toHaveBeenCalled();

      broker.resolveAuthorizationContext.mockRejectedValueOnce(new Error('database is away'));
      await expectNothing(MANIFEST);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Avatar request could not be authorized', {
        companionId: HERS, reason: 'database is away',
      });
    });

    it('without fleet sign-in, whatever the cookie holds', async () => {
      await start({ adminToken: ADMIN_TOKEN });
      await expectNothing(MANIFEST, {});
      await expectNothing(MANIFEST, { Cookie: 'psfn_token=%E0%A4%A; __Host-psfn_session=%zz; =; ;%' });
      await expectNothing(MANIFEST, { Cookie: `__Host-psfn_session=${SESSION}` });
    });

    it('without an operator token no cookie value opens the door', async () => {
      await start({ adminToken: undefined });
      await expectNothing(MANIFEST, { Cookie: 'psfn_token=' });
      await expectNothing(MANIFEST, { Cookie: 'psfn_token=undefined' });
    });
  });

  describe('never leaves her folder', () => {
    const TRAVERSALS = [
      '../secret.glb',
      '../../secret.glb',
      '..%2fsecret.glb',
      '%2e%2e/secret.glb',
      '%2e%2e%2fsecret.glb',
      '..%252fsecret.glb',
      '..%5csecret.glb',
      '..\\secret.glb',
      '%00secret.glb',
      '//etc/passwd',
    ].map(end => `/v1/companions/${HERS}/avatar/files/${end}`);

    beforeEach(() => {
      put(join(root, HERS, 'secret.glb'), 'secret');
      put(avatarPath(HERS, 'secret.glb'), 'secret');
    });

    it.each(TRAVERSALS)('for the URL %s', async (path) => {
      // Our listener refuses such a target before any route sees it.
      expect(await ask(path)).toMatchObject({ status: 400, body: Buffer.alloc(0) });

      // The route does not count on that.
      bareServer = createServer((request, response) => { void route.handle(request, response); });
      await new Promise<void>(resolve => { bareServer!.listen(0, '127.0.0.1', resolve); });
      port = (bareServer.address() as AddressInfo).port;
      await expectNothing(path);
    });

    it.each(['../secret.glb', 'models/../../secret.glb', '/etc/passwd', '..\\secret.glb', '%2e%2e/secret.glb'])(
      'for the file name %s in the manifest',
      async (file) => {
        const sha256 = sha256Of(Buffer.from('secret'));
        putManifest(manifestOf({ model: { file, sha256, bytes: 6 } }));
        await expectNothing(avatarFilePath(HERS, sha256));
        await expectNothing(avatarManifestPath(HERS));
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls[0]).toEqual(['Avatar request failed', {
          companionId: HERS,
          reason: 'avatar manifest: models[0].file must be a plain relative name that ends in .glb, .vrm or .vrma',
        }]);
      },
    );

    it.each<[string, () => void, string]>([
      ['a file that is a link, even to a file of her own', () => {
        put(join(root, HERS, 'kept', 'desk.vrm'), MODEL);
        unlinkSync(avatarPath(HERS, 'models', 'desk.vrm'));
        symlinkSync(join(root, HERS, 'kept', 'desk.vrm'), avatarPath(HERS, 'models', 'desk.vrm'));
      }, 'avatar file desk: ELOOP'],
      ['a subfolder that is a link', () => {
        renameSync(avatarPath(HERS, 'models'), join(root, HERS, 'kept'));
        symlinkSync(join(root, HERS, 'kept'), avatarPath(HERS, 'models'));
      }, 'avatar file desk: a symbolic link leads to it'],
      ['a subfolder that is a link to somewhere else', () => {
        renameSync(avatarPath(HERS, 'models'), join(root, 'elsewhere'));
        symlinkSync(join(root, 'elsewhere'), avatarPath(HERS, 'models'));
      }, 'avatar file desk: Contained file source resolves outside its authenticated root'],
      ['a folder that is a link to the avatar of another companion', () => {
        rmSync(avatarPath(HERS), { recursive: true });
        symlinkSync(avatarPath(OTHER), avatarPath(HERS));
      }, 'avatar manifest: Contained file source resolves outside its authenticated root'],
      ['a manifest that is a link', () => {
        renameSync(avatarPath(HERS, 'manifest.json'), join(root, HERS, 'kept.json'));
        symlinkSync(join(root, HERS, 'kept.json'), avatarPath(HERS, 'manifest.json'));
      }, 'avatar manifest: ELOOP'],
    ])('for %s', async (_name, plant, reason) => {
      plant();
      await expectNothing(avatarFilePath(HERS, sha256Of(MODEL)));
      expect(warn).toHaveBeenCalledExactlyOnceWith('Avatar request failed', { companionId: HERS, reason });
    });
  });

  describe('serves only what the manifest describes', () => {
    const FILE = avatarFilePath(HERS, sha256Of(MODEL));

    it.each<[string, () => void, string]>([
      ['a file with other content', () => {
        put(avatarPath(HERS, 'models', 'desk.vrm'), Buffer.from('glTF synthetic mOdel'));
      }, 'avatar file desk: its content does not have the sha256 in the manifest'],
      ['a truncated file', () => {
        truncateSync(avatarPath(HERS, 'models', 'desk.vrm'), MODEL.byteLength - 1);
      }, 'avatar file desk: its size is not the one in the manifest'],
      ['a file that is longer than listed', () => {
        put(avatarPath(HERS, 'models', 'desk.vrm'), Buffer.concat([MODEL, Buffer.from('!')]));
      }, 'avatar file desk: its size is not the one in the manifest'],
      ['a file that is missing', () => {
        unlinkSync(avatarPath(HERS, 'models', 'desk.vrm'));
      }, 'avatar file desk: ENOENT'],
      ['a folder in place of the file', () => {
        unlinkSync(avatarPath(HERS, 'models', 'desk.vrm'));
        mkdirSync(avatarPath(HERS, 'models', 'desk.vrm'));
      }, 'avatar file desk: Contained file source must be a regular file'],
      ['a file above 64 MiB', () => {
        truncateSync(avatarPath(HERS, 'models', 'desk.vrm'), 64 * 1024 * 1024 + 1);
        putManifest(manifestOf({ model: { bytes: 64 * 1024 * 1024 + 1 } }));
      }, 'avatar manifest: models[0].bytes must be a whole number from 1 to 64 MiB'],
      ['a manifest above 256 KiB', () => {
        put(avatarPath(HERS, 'manifest.json'), JSON.stringify(manifestOf()).padEnd(256 * 1024 + 1));
      }, 'avatar manifest: it is larger than 256 KiB'],
      ['a manifest that is not JSON', () => {
        put(avatarPath(HERS, 'manifest.json'), '{"file": "models/desk.vrm",,}');
      }, 'avatar manifest: manifest.json is not valid JSON'],
    ])('and not %s', async (_name, change, reason) => {
      change();
      await expectNothing(FILE);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Avatar request failed', { companionId: HERS, reason });
    });

    it('and not a file that lies in the folder without being listed', async () => {
      const content = Buffer.from('glTF unlisted');
      put(avatarPath(HERS, 'models', 'unlisted.vrm'), content);
      await expectNothing(avatarFilePath(HERS, sha256Of(content)));
    });

    it('and notices that a file was replaced after it had been served', async () => {
      expect(await ask(FILE)).toMatchObject({ status: 200 });
      put(avatarPath(HERS, 'models', 'desk.vrm'), Buffer.from('glTF synthetic mOdel'));
      await expectNothing(FILE);
      put(avatarPath(HERS, 'models', 'desk.vrm'), MODEL);
      expect(await ask(FILE)).toMatchObject({ status: 200, body: MODEL });
    });
  });

  describe('reads a big file in pieces', () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 'big synthetic model ');
    const bigFile = avatarFilePath(HERS, sha256Of(big));

    let handle: MockInstance<CompanionAvatarRoute['handle']>;

    beforeEach(() => {
      put(avatarPath(HERS, 'models', 'desk.vrm'), big);
      putManifest(manifestOf({ model: { sha256: sha256Of(big), bytes: big.byteLength } }));
      handle = vi.spyOn(route, 'handle');
    });

    /** The browser sees the end first. Only then does the gateway close the file and write its log line. */
    const handled = async (): Promise<void> => {
      await Promise.all(handle.mock.results.map(result => result.value as Promise<void>));
    };

    /** Bytes read from disk in pieces, without the manifest. */
    const countReads = async (run: () => Promise<unknown>): Promise<{ bytes: number; largest: number }> => {
      const probe = await open(avatarPath(HERS, 'manifest.json'));
      const reads = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, 'read');
      await probe.close();
      try {
        await run();
        const manifestBytes = statSync(avatarPath(HERS, 'manifest.json')).size;
        const sizes = reads.mock.calls
          .map(([options]) => (options as unknown as { buffer: Buffer }).buffer.byteLength)
          .filter(size => size !== manifestBytes);
        return { bytes: sizes.reduce((sum, size) => sum + size, 0), largest: Math.max(...sizes) };
      } finally {
        reads.mockRestore();
      }
    };

    /** Stops the clock this long after the file was written. */
    const stopClockAfter = (ms: number): void => {
      vi.setSystemTime(statSync(avatarPath(HERS, 'models', 'desk.vrm')).ctimeMs + ms);
    };

    it('hashes it again for every request while it is only just written', async () => {
      stopClockAfter(900);
      const reads = await countReads(async () => {
        await ask(bigFile);
        await ask(bigFile);
      });
      expect(reads.bytes).toBe(4 * big.byteLength);
    });

    it('hashes it once and never holds more than 64 KiB of it at a time', async () => {
      stopClockAfter(1_100);
      const first = await countReads(async () => {
        const replies = await Promise.all([ask(bigFile), ask(bigFile), ask(bigFile)]);
        for (const reply of replies) expect(reply.body.equals(big)).toBe(true);
      });
      // Once for the hash, although three asked at the same time, and once for each of them.
      expect(first).toEqual({ bytes: 4 * big.byteLength, largest: 64 * 1024 });

      const later = await countReads(async () => await ask(bigFile));
      expect(later.bytes).toBe(big.byteLength);

      const headersOnly = await countReads(async () => await ask(bigFile, SIGNED_IN, 'HEAD'));
      expect(headersOnly.bytes).toBe(0);
    });

    /** More than the sockets between us can swallow, so the server has to wait for its reader. */
    const putHuge = (): string => {
      const huge = Buffer.alloc(48 * 1024 * 1024, 'huge synthetic model');
      put(avatarPath(HERS, 'models', 'desk.vrm'), huge);
      putManifest(manifestOf({ model: { sha256: sha256Of(huge), bytes: huge.byteLength } }));
      return avatarFilePath(HERS, sha256Of(huge));
    };

    it('breaks off when the file is overwritten while it is being sent', async () => {
      const response = await open_(putHuge(), SIGNED_IN);
      expect(response.statusCode).toBe(200);
      const handle = await open(avatarPath(HERS, 'models', 'desk.vrm'), 'r+');
      await handle.write(Buffer.from('changed'), 0, 7, 40 * 1024 * 1024);
      await handle.close();

      let received = 0;
      await expect((async () => {
        for await (const piece of response) received += (piece as Buffer).byteLength;
      })()).rejects.toThrow('aborted');
      expect(received).toBeLessThan(48 * 1024 * 1024);
      await handled();
      expect(warn).toHaveBeenCalledExactlyOnceWith('Avatar request failed', {
        companionId: HERS, reason: 'it changed while it was being read',
      });
    });

    it('closes the file without a fuss when the browser goes away', async () => {
      const response = await open_(putHuge(), SIGNED_IN);
      expect(openFiles()).toBe(1);
      response.destroy();
      await handled();
      expect(openFiles()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });

    it('does the same when the browser goes away before the file is checked', async () => {
      const waiting = httpRequest({
        host: '127.0.0.1', port, path: putHuge(), headers: { Host: HOST, ...SIGNED_IN },
      }).on('error', () => undefined);
      waiting.end();
      await vi.waitFor(() => { expect(openFiles()).toBe(1); }, { interval: 1 });
      waiting.destroy();
      await handled();
      expect(openFiles()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
