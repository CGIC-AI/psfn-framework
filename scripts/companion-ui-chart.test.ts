import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { extractContainerEnv, findObject } from './verify-chart-render.js';

const hub = {
  enabled: true,
  textOnly: true,
  // A Hub must have something to speak for: an enrolled device, or a Voxta client.
  voxta: { enabled: true, authTokenSecretRef: { name: 'hub-voxta-test', key: 'VOXTA_AUTH_TOKEN' } },
  image: { repository: 'registry.example/psfn-hub', tag: '1.2.3' },
  identity: { satelliteId: 'hub-example', endpointId: 'endpoint-example', claimType: 'satellite.endpoint' },
};

/** The Companion UI behind the sign-in of the canonical origin. */
function render(overrides: { satelliteHub?: unknown; ingress?: Record<string, unknown>; guestMode?: string } = {}): string {
  const result = spawnSync('helm', ['template', 'psfn', 'deploy/helm/psfn', '--values', '-'], {
    encoding: 'utf8',
    input: JSON.stringify({
      secrets: { create: false, existingSecret: 'companion-ui-test-app' },
      postgres: { auth: { existingSecret: 'companion-ui-test-postgres' } },
      fleetAuth: { enabled: true },
      companionUiTest: {
        enabled: true,
        image: { repository: 'registry.example/companion-ui', tag: '1.2.3' },
        ...(overrides.guestMode ? { guestMode: overrides.guestMode } : {}),
      },
      ...(overrides.satelliteHub ? { satelliteHub: overrides.satelliteHub } : {}),
      ingress: {
        enabled: true,
        gateway: { enabled: true, host: 'psfn.example.test', tls: { enabled: true, secretName: 'example-tls' } },
        ...overrides.ingress,
      },
    }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('Companion UI in the chart', () => {
  it('needs no Satellite Hub', () => {
    const manifest = render();
    expect(findObject(manifest, 'Deployment', 'psfn-satellite-hub')).toBeUndefined();
    expect(extractContainerEnv(manifest, 'psfn-gateway', 'gateway').get('FLEET_SSO_COMPANION_UI_ORIGIN')?.value)
      .toMatch(/^http:\/\/psfn-/u);
  });

  it('ignores the guest mode that values of a deployment may still carry', () => {
    expect(render({ guestMode: 'explicit' })).toBe(render());
  });

  it('sends everything on the canonical origin, the browser socket included, to the gateway', () => {
    const manifest = render({ satelliteHub: hub });
    expect(findObject(manifest, 'Deployment', 'psfn-satellite-hub')).toBeDefined();
    expect(findObject(manifest, 'Ingress', 'psfn-gateway')?.spec).toMatchObject({
      rules: [{
        host: 'psfn.example.test',
        http: { paths: [{ path: '/', backend: { service: { port: { name: 'http-api' } } } }] },
      }],
    });
  });

  it('lets the ingress controller reach a Hub only through an Ingress of its own', () => {
    const admitsController = (manifest: string): boolean => JSON.stringify(
      findObject(manifest, 'NetworkPolicy', 'psfn-satellite-hub')?.spec,
    ).includes('traefik');
    expect(admitsController(render({ satelliteHub: hub }))).toBe(false);
    expect(admitsController(render({
      satelliteHub: hub,
      ingress: { satelliteHub: { enabled: true, host: 'hub.example.test' } },
    }))).toBe(true);
  });
});
