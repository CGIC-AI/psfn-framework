import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetAuthorizationContext } from '../../boundary/gateway/fleet-authorization-context.js';
import type { ApiServer } from '../../channels/api/server.js';
import { avatarFilePath, avatarManifestPath } from '../../shared/contracts/avatar-manifest.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import { startOptionalGatewayApiServer } from './api-surface.js';

const HERS = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const HOST = 'companion.example.test';
const ADMIN_TOKEN = 'admin-token-6f82db13a507e9c4b1062ad9';
const SESSION = 'S'.repeat(43);
const KEYS = { API_KEY: 'api-token-70e9db3a18264cf5b8d10a92', ADMIN_TOKEN };
const PROXY = { 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.10' };

type Options = Parameters<typeof startOptionalGatewayApiServer>[0];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(resolve => { probe.listen(0, '127.0.0.1', resolve); });
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => { probe.close(resolve); });
  return port;
}

/** `main.ts` passes the options below; only the stores and the agent behind them are stand-ins. */
describe('gateway API surface with avatars', () => {
  let root: string;
  let server: ApiServer | undefined;
  let port: number;

  const modelOf = (companionId: string) => Buffer.from(`glTF synthetic model of ${companionId}`);
  const hashOf = (companionId: string) => createHash('sha256').update(modelOf(companionId)).digest('hex');
  const dataDirOf = (companionId: string) => join(root, 'companions', companionId);

  const start = async ({ config, ...options }: Partial<Record<keyof Options, unknown>>): Promise<void> => {
    port = await freePort();
    server = await startOptionalGatewayApiServer({
      apiHost: '127.0.0.1',
      apiPort: port,
      gateway: { isIcpAutonomyConfigured: () => false },
      satelliteRegistryProvider: () => ({ enabled: false, satellites: [] }),
      multiCompanion: false,
      intakeScreeningMode: 'shadow',
      intakeScreening: testShadowIntakeScreening(),
      config: {
        companionId: HERS,
        companionDataDir: dataDirOf(HERS),
        dataDir: root,
        characterName: 'Test Companion',
        sttProvider: 'disabled',
        ttsProvider: 'disabled',
        ...(config as object | undefined),
      },
      ...options,
    } as unknown as Options);
  };

  const ask = async (path: string, headers: OutgoingHttpHeaders): Promise<{ status?: number; body: string }> =>
    await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers: { Host: HOST, ...headers } }, (response) => {
        let body = '';
        response.setEncoding('utf8').on('data', (piece: string) => { body += piece; });
        response.on('end', () => { resolve({ status: response.statusCode, body }); });
      }).on('error', reject).end();
    });

  const expectAvatarOf = async (companionId: string, headers: OutgoingHttpHeaders): Promise<void> => {
    expect(await ask(avatarManifestPath(companionId), headers)).toMatchObject({ status: 200 });
    expect(await ask(avatarFilePath(companionId, hashOf(companionId)), headers))
      .toEqual({ status: 200, body: modelOf(companionId).toString('utf8') });
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'psfn-avatar-surface-'));
    for (const companionId of [HERS, SECOND]) {
      const folder = join(dataDirOf(companionId), 'avatar');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'desk.vrm'), modelOf(companionId));
      writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
        schema: 'psfn.avatar/1',
        name: 'Test figure',
        models: [{
          id: 'desk',
          file: 'desk.vrm',
          sha256: hashOf(companionId),
          bytes: modelOf(companionId).byteLength,
          deviceClass: 'desktop',
          materialRoles: {},
        }],
        motions: [],
      }));
    }
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  const fleet = () => ({
    persistenceRoot: root,
    workspacesRoot: join(root, 'workspaces'),
    sharedWorkspacePath: join(root, 'shared'),
    companions: [HERS, SECOND].map(companionId => ({
      companionId,
      companionDataDir: dataDirOf(companionId),
      characterCardPath: join(dataDirOf(companionId), 'companion.json'),
      personalWorkspacePath: join(root, 'workspaces', companionId),
      postgresSchema: `companion_${companionId.slice(0, 4)}`,
    })),
  });

  it('serves the one companion of a gateway without fleet sign-in to the ADMIN_TOKEN cookie', async () => {
    await start({ env: { ...KEYS, COMPANION_UI_ORIGIN: `https://${HOST}` } });
    await expectAvatarOf(HERS, { Cookie: `psfn_token=${ADMIN_TOKEN}` });
    expect(await ask(avatarManifestPath(HERS), {})).toMatchObject({ status: 404 });
    expect(await ask(avatarManifestPath(SECOND), { Cookie: `psfn_token=${ADMIN_TOKEN}` })).toMatchObject({ status: 404 });
  });

  it('serves every companion of a gateway with several', async () => {
    await start({
      config: { companionFleet: fleet() },
      env: { ...KEYS, COMPANION_UI_ORIGIN: `https://${HOST}` },
      multiCompanion: true,
      intakeScreening: null,
      intakeScreeningForCompanion: testShadowIntakeScreening,
    });
    await expectAvatarOf(HERS, { Cookie: `psfn_token=${ADMIN_TOKEN}` });
    await expectAvatarOf(SECOND, { Cookie: `psfn_token=${ADMIN_TOKEN}` });
  });

  it('has no such route where no Companion UI origin is configured', async () => {
    await start({ env: KEYS });
    expect(await ask(avatarManifestPath(HERS), { Cookie: `psfn_token=${ADMIN_TOKEN}` }))
      .toMatchObject({ status: 404, body: expect.stringContaining('No route for GET') });
  });

  it('asks the fleet broker who may see whom, behind the trusted proxy', async () => {
    const resolveAuthorizationContext = vi.fn(async (input: unknown) => {
      const { companionId, action } = input as Record<string, string>;
      if (companionId !== HERS) throw new Error('not hers');
      return { companionId, authorization: { action } } as unknown as FleetAuthorizationContext;
    });
    await start({
      config: {
        companionFleet: fleet(),
        fleetAuth: {
          canonicalOrigin: `https://${HOST}`,
          callbackPath: '/v1/fleet-auth/callback',
          provider: { kind: 'discord' },
        },
      },
      env: { ...KEYS, FLEET_SSO_TRUST_PROXY: 'true' },
      adminPort: 19_443,
      multiCompanion: true,
      intakeScreening: null,
      intakeScreeningForCompanion: testShadowIntakeScreening,
      fleetAuthBroker: { resolveAuthorizationContext },
      fleetAuthEscalation: {},
      fleetAuthTrustedHostRecovery: {},
      fleetAuthLifecycleCeremonies: {},
      fleetAuthOperatorAccountAuthority: {},
      fleetAuthChildAssertions: {},
      fleetAuthRequestCapabilities: {},
      fleetAuthRequestCapabilityVerifier: {},
      fleetAuthRequestCapabilityReplay: {},
      fleetAuthGardenDoorAuthorizationAudit: {},
      fleetPortalAuthorization: {},
      fleetPortalIcpPosture: {},
      fleetModelUsage: {},
      primaryEmbodiments: {},
    });
    const signedIn = { ...PROXY, Cookie: `__Host-psfn_session=${SESSION}` };
    await expectAvatarOf(HERS, signedIn);
    expect(await ask(avatarManifestPath(SECOND), signedIn)).toMatchObject({ status: 404 });
    expect(resolveAuthorizationContext).toHaveBeenCalledWith(expect.objectContaining({
      sessionToken: SESSION, companionId: SECOND, action: 'companion.read',
    }));
    await expectAvatarOf(SECOND, { ...PROXY, Cookie: `psfn_token=${ADMIN_TOKEN}` });
    expect(await ask(avatarManifestPath(HERS), { Cookie: signedIn.Cookie })).toMatchObject({ status: 404 });
  });
});
