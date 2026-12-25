import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createPlainServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LOOPBACK_TLS_CERTIFICATE, LOOPBACK_TLS_PRIVATE_KEY } from '../src/test-support/loopback-tls-certificate.js';
import { findContainer } from './verify-chart-render.js';

const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const CERTIFICATE = { cert: LOOPBACK_TLS_CERTIFICATE, key: LOOPBACK_TLS_PRIVATE_KEY };

interface Probe {
  exec?: { command: string[] };
  tcpSocket?: unknown;
  periodSeconds: number;
  timeoutSeconds: number;
  failureThreshold: number;
}

function render(values: Record<string, unknown>): string {
  const result = spawnSync('helm', ['template', 'psfn', 'deploy/helm/psfn',
    '--values', 'scripts/fixtures/helm-nonproduction-values.yaml', '--values', '-'], {
    encoding: 'utf8',
    input: JSON.stringify(values),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function livenessOf(manifest: string, deployment: string, container: string): Probe {
  const probe = findContainer(manifest, deployment, container)?.livenessProbe as Probe | undefined;
  if (!probe) throw new Error(`${deployment} has no liveness probe for ${container}`);
  return probe;
}

const single = render({});
const fleet = render({
  fleetAuth: { enabled: true },
  ingress: { enabled: true, gateway: { enabled: true, host: 'gateway.example.test',
    path: '/', pathType: 'Prefix', tls: { enabled: true, secretName: 'gateway-tls' } } },
  bootstrap: { seedOwnerFiles: false },
  fleet: { enabled: true, companions: [{ companionId: COMPANION_ID, postgresSchema: 'companion_main', authSecret: {} }] },
  runtime: { companionId: COMPANION_ID, companionDataDir: `/runtime/companions/${COMPANION_ID}`,
    characterCardPath: `/runtime/companions/${COMPANION_ID}/companion.json`,
    workspacePath: `/runtime/workspaces/personal/${COMPANION_ID}` },
});
const PROBES = [
  { name: 'gateway', tls: false, probe: livenessOf(single, 'psfn-gateway', 'gateway') },
  { name: 'agent', tls: true, probe: livenessOf(single, 'psfn-agent', 'agent') },
  { name: 'agent of a fleet', tls: true, probe: livenessOf(fleet, `psfn-agent-${COMPANION_ID}`, 'agent') },
];

describe.each(PROBES)('the liveness probe of the $name', ({ tls, probe }) => {
  let certificates = '';
  const servers: Server[] = [];

  beforeAll(() => {
    certificates = mkdtempSync(join(tmpdir(), 'psfn-liveness-'));
    writeFileSync(join(certificates, 'tls.crt'), LOOPBACK_TLS_CERTIFICATE);
    writeFileSync(join(certificates, 'tls.key'), LOOPBACK_TLS_PRIVATE_KEY);
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  afterAll(() => rmSync(certificates, { recursive: true, force: true }));

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    return (server.address() as AddressInfo).port;
  }

  /** Runs the script of the chart as it is, only less patient. */
  async function exitCodeOnPort(port: number): Promise<number | null> {
    const [, flag, script] = probe.exec!.command;
    const child = spawn(process.execPath, [flag!, script!.replace('timeout: 8000', 'timeout: 400')], {
      env: {
        ...process.env,
        API_PORT: String(port),
        API_KEY: 'liveness-fixture-key',
        ADMIN_TRANSPORT_LISTEN_PORT: String(port),
        ADMIN_TRANSPORT_TLS_CERT_PATH: join(certificates, 'tls.crt'),
        ADMIN_TRANSPORT_TLS_KEY_PATH: join(certificates, 'tls.key'),
      },
      stdio: 'ignore',
    });
    return await new Promise(resolve => { child.once('close', resolve); });
  }

  it('asks for an answer, and gives a slow one minutes', () => {
    expect(probe.tcpSocket).toBeUndefined();
    expect(probe.exec?.command[2]).toContain('timeout: 8000');
    expect(probe.timeoutSeconds * 1000).toBeGreaterThan(8000);
    expect(probe.periodSeconds).toBeGreaterThan(probe.timeoutSeconds);
    expect(probe.periodSeconds * probe.failureThreshold).toBeGreaterThanOrEqual(180);
  });

  it.each([200, 401, 503])('takes the answer %i as alive', async (status) => {
    let requests = 0;
    const answer = (_request: unknown, response: { writeHead(code: number): { end(): void } }): void => {
      requests += 1;
      response.writeHead(status).end();
    };
    // An agent lets in only who has a certificate. This one has signed itself.
    const server = tls
      ? createHttpsServer({ ...CERTIFICATE, ca: LOOPBACK_TLS_CERTIFICATE, requestCert: true }, answer)
      : createHttpServer(answer);
    expect(await exitCodeOnPort(await listen(server))).toBe(0);
    expect(requests).toBe(1);
  });

  it('takes a refusal by the process itself as alive', async () => {
    // An agent reads its authority once. After a renewal by another one it refuses this certificate, and is well.
    const server = tls
      ? createHttpsServer({ ...CERTIFICATE, ca: rootCertificates[0]!, requestCert: true })
      : createPlainServer(socket => { socket.destroy(); });
    expect(await exitCodeOnPort(await listen(server))).toBe(0);
  });

  it('fails for a process whose port is open and which answers nothing', async () => {
    // What a blocked process looks like from outside: the connection is accepted, and that is all.
    expect(await exitCodeOnPort(await listen(createPlainServer(socket => { socket.on('error', () => undefined); })))).toBe(1);
  });

  it('fails when nothing listens', async () => {
    const server = createPlainServer();
    const port = await listen(server);
    await new Promise(resolve => { server.close(resolve); });
    expect(await exitCodeOnPort(port)).toBe(1);
  });
});
