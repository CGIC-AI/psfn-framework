import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const CHILD_SOURCE = String.raw`
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { EventBus } from './src/shared/event-bus.ts';
import { ApiServer } from './src/channels/api/server.ts';
import { createApiHttpServer } from './src/channels/api/server/http.ts';

const API_KEY = 'invented-request-target-api-key-2026';
const failures = [];
process.on('uncaughtException', error => {
  failures.push({ type: 'uncaughtException', name: error?.name });
  process.exitCode = 1;
});
process.on('unhandledRejection', error => {
  failures.push({ type: 'unhandledRejection', name: error?.name });
  process.exitCode = 1;
});

async function allocatePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function sendRawUpgrade(port, target, authorization) {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = Buffer.alloc(0);
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(response.toString('latin1'));
    };
    const timeout = setTimeout(() => {
      socket.destroy();
      finish(new Error('raw upgrade timed out'));
    }, 1_000);
    socket.on('data', chunk => {
      response = Buffer.concat([response, chunk]);
      if (response.includes(Buffer.from('\r\n\r\n'))
        && response.toString('latin1').startsWith('HTTP/1.1 101 ')) {
        socket.destroy();
      }
    });
    socket.once('error', error => finish(error));
    socket.once('close', () => finish());
    socket.once('connect', () => {
      socket.write([
        'GET ' + target + ' HTTP/1.1',
        'Host: 127.0.0.1:' + String(port),
        ...(authorization ? ['Authorization: Bearer ' + authorization] : []),
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
    });
  });
}

async function sendRawHttp(port, target, hosts, authorization) {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = Buffer.alloc(0);
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(response.toString('latin1'));
    };
    const timeout = setTimeout(() => {
      socket.destroy();
      finish(new Error('raw HTTP request timed out'));
    }, 1_000);
    socket.on('data', chunk => { response = Buffer.concat([response, chunk]); });
    socket.once('error', error => finish(error));
    socket.once('close', () => finish());
    socket.once('connect', () => {
      socket.write([
        'GET ' + target + ' HTTP/1.1',
        ...hosts.map(host => 'Host: ' + host),
        ...(authorization ? ['Authorization: Bearer ' + authorization] : []),
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
    });
  });
}

function assertContentFreeRejection(response) {
  assert.match(response, /^HTTP\/1\.1 (?:400|404) /u);
  const separator = response.indexOf('\r\n\r\n');
  assert.notEqual(separator, -1);
  assert.ok(['', '0\r\n\r\n'].includes(response.slice(separator + 4)));
}

async function openWebSocket(url) {
  const socket = new WebSocket(url, { headers: { Authorization: 'Bearer ' + API_KEY } });
  await once(socket, 'open');
  return socket;
}

const port = await allocatePort();
let runtimeAttaches = 0;
let runtimeDetaches = 0;
let agentCalls = 0;
const api = new ApiServer({
  port,
  host: '127.0.0.1',
  companionId: '11111111-1111-4111-8111-111111111111',
  apiKey: API_KEY,
  eventBus: new EventBus(),
  agentLoop: { handleMessage: async () => { agentCalls += 1; return { content: '' }; } },
  sessionManager: { recordAssistantMessage() {} },
  voiceWebSocketRuntime: {
    attach(connection) {
      runtimeAttaches += 1;
      const removeClose = connection.onClose(() => {});
      return () => {
        runtimeDetaches += 1;
        removeClose();
      };
    },
    stop() {},
  },
});

await api.start();
try {
  const canonicalHost = '127.0.0.1:' + String(port);
  const hostileHttpRequests = [
    { target: 'http://[', hosts: [canonicalHost] },
    { target: '/', hosts: [] },
    { target: '/', hosts: ['['] },
    { target: '/', hosts: ['user@example.test'] },
    { target: '/', hosts: ['example.test/path'] },
    { target: '/', hosts: [canonicalHost, 'example.test'] },
    { target: 'http://example.test/v1/models', hosts: [canonicalHost] },
    { target: 'http://user@' + canonicalHost + '/v1/models', hosts: [canonicalHost] },
    { target: '//example.test/v1/models', hosts: [canonicalHost] },
    { target: '/v1/%6dodels', hosts: [canonicalHost] },
    { target: '/v1/../v1/models', hosts: [canonicalHost] },
    { target: '/v1/models%00', hosts: [canonicalHost] },
    { target: '/v1/models%', hosts: [canonicalHost] },
    { target: '/v1/models%2Fsecret', hosts: [canonicalHost] },
    { target: '/v1/models%5Csecret', hosts: [canonicalHost] },
    { target: '/v1/%2E%2E/models', hosts: [canonicalHost] },
    { target: '/v1/models%3a', hosts: [canonicalHost] },
    { target: '/v1/models%C3', hosts: [canonicalHost] },
    { target: '/v1/models%252Fsecret', hosts: [canonicalHost] },
  ];
  for (let repetition = 0; repetition < 2; repetition += 1) {
    for (const request of hostileHttpRequests) {
      assertContentFreeRejection(await sendRawHttp(port, request.target, request.hosts));
    }
  }

  const hostileTargets = [
    'http://[',
    'http://user@example.test/v1/voice/ws',
    'http://example.test/v1/voice/ws',
    '//example.test/v1/voice/ws',
    '/v1/voice/%77s',
    '/v1/voice/../voice/ws',
    '/v1/voice/ws%00',
    '/v1/voice/ws%0d%0a',
    '/v1/voice/ws%',
    '/v1/voice/ws#fragment',
    '/v1/voice/ws?session_id=%00',
  ];
  for (let repetition = 0; repetition < 2; repetition += 1) {
    for (const target of hostileTargets) {
      assertContentFreeRejection(await sendRawUpgrade(port, target));
    }
  }
  assert.match(await sendRawUpgrade(port, '/not-a-voice-route'), /^HTTP\/1\.1 404 /u);
  assert.match(
    await sendRawUpgrade(port, 'http://127.0.0.1:' + String(port) + '/not-a-voice-route'),
    /^HTTP\/1\.1 404 /u,
  );
  assert.deepEqual(failures, []);
  assert.equal(runtimeAttaches, 0);
  assert.equal(runtimeDetaches, 0);
  assert.equal(agentCalls, 0);

  const authenticatedHttp = await sendRawHttp(port, '/v1/models', [canonicalHost], API_KEY);
  assert.match(authenticatedHttp, /^HTTP\/1\.1 200 /u);
  const authenticatedAbsoluteHttp = await sendRawHttp(
    port,
    'http://' + canonicalHost + '/v1/models',
    [canonicalHost],
    API_KEY,
  );
  assert.match(authenticatedAbsoluteHttp, /^HTTP\/1\.1 200 /u);
  // Required in-segment encodings (an encoded ':' in a session id, UTF-8 text)
  // reach routing instead of being refused as malformed targets.
  for (const target of ['/v1/unrouted/api%3Aprincipal%3Asession', '/v1/unrouted/caf%C3%A9']) {
    const routed = await sendRawHttp(port, target, [canonicalHost], API_KEY);
    assert.doesNotMatch(routed, /^HTTP\/1\.1 400 /u);
    assert.match(routed, /^HTTP\/1\.1 404 /u);
  }

  const absolute = await sendRawUpgrade(
    port,
    'http://127.0.0.1:' + String(port) + '/v1/voice/ws?session_id=absolute',
    API_KEY,
  );
  assert.match(absolute, /^HTTP\/1\.1 101 /u);

  const socket = await openWebSocket('ws://127.0.0.1:' + String(port) + '/v1/voice/ws?session_id=origin');
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  assert.equal(runtimeAttaches, 2);
  assert.deepEqual(failures, []);
} finally {
  await api.stop();
}

const containmentPort = await allocatePort();
let containedRequestFailures = 0;
let containedUpgradeFailures = 0;
const containmentServer = createApiHttpServer({
  handleRequest(request, response) {
    if (request.url === '/request-local-failure') {
      throw new TypeError('invented request-local HTTP parser failure');
    }
    response.end('alive');
  },
  handleUpgrade() {
    throw new TypeError('invented request-local parser failure');
  },
  handleRequestFailure() { containedRequestFailures += 1; },
  handleUpgradeFailure() { containedUpgradeFailures += 1; },
});
containmentServer.listen(containmentPort, '127.0.0.1');
await once(containmentServer, 'listening');
try {
  assertContentFreeRejection(await sendRawHttp(
    containmentPort,
    '/request-local-failure',
    ['127.0.0.1:' + String(containmentPort)],
  ));
  assertContentFreeRejection(await sendRawUpgrade(containmentPort, '/request-local-failure'));
  assert.equal(containedRequestFailures, 1);
  assert.equal(containedUpgradeFailures, 1);
  assert.match(
    await sendRawHttp(containmentPort, '/alive', ['127.0.0.1:' + String(containmentPort)]),
    /^HTTP\/1\.1 200 /u,
  );
  assert.deepEqual(failures, []);
} finally {
  await new Promise(resolve => containmentServer.close(resolve));
}

// Whoever looks a caller up before answering leaves the socket waiting. The
// caller may be a stranger, and may reset the connection in the meantime.
const waitingPort = await allocatePort();
const waiting = Promise.withResolvers();
const waitingServer = createApiHttpServer({
  handleRequest(_request, response) { response.end('alive'); },
  handleUpgrade(_request, socket) { waiting.resolve(socket); },
});
waitingServer.listen(waitingPort, '127.0.0.1');
await once(waitingServer, 'listening');
try {
  const caller = net.connect(waitingPort, '127.0.0.1');
  caller.write('GET /waiting HTTP/1.1\r\nHost: 127.0.0.1:' + String(waitingPort)
    + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const socket = await waiting.promise;
  // Not events.once: it would listen for the very error nobody else hears.
  const closed = new Promise(resolve => socket.once('close', resolve));
  caller.resetAndDestroy();
  await closed;
  assert.match(
    await sendRawHttp(waitingPort, '/alive', ['127.0.0.1:' + String(waitingPort)]),
    /^HTTP\/1\.1 200 /u,
  );
  assert.deepEqual(failures, []);
} finally {
  await new Promise(resolve => waitingServer.close(resolve));
}

console.log('PSFN_REQUEST_TARGET_RESULT:' + JSON.stringify({
  runtimeAttaches,
  runtimeDetaches,
  agentCalls,
  containedRequestFailures,
  containedUpgradeFailures,
  failures,
}));
`;

it('survives repeated hostile API request targets and admits legitimate HTTP and voice clients', () => {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', CHILD_SOURCE],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, LOG_LEVEL: 'error' },
      timeout: 20_000,
    },
  );

  const resultLine = child.stdout
    .split('\n')
    .find(line => line.startsWith('PSFN_REQUEST_TARGET_RESULT:'));
  expect({ status: child.status, signal: child.signal, stderr: child.stderr }).toEqual({
    status: 0,
    signal: null,
    stderr: '',
  });
  expect(resultLine).toBe('PSFN_REQUEST_TARGET_RESULT:' + JSON.stringify({
    runtimeAttaches: 2,
    runtimeDetaches: 2,
    agentCalls: 0,
    containedRequestFailures: 1,
    containedUpgradeFailures: 1,
    failures: [],
  }));
});
