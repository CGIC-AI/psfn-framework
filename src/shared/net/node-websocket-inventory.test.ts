import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverNodeWebSocketModules } from '../../test-support/node-websocket-source-inventory.js';

type InventoryDisposition =
  | 'bounded-acceptor'
  | 'bounded-owner-support'
  | 'bounded-single-client'
  | 'finite-one-shot-cli'
  | 'non-production-smoke'
  | 'preexisting-gateway-owner'
  | 'preexisting-hub-owner'
  | 'separate-api-voice-bead';

// Import-aware discovery covers every production Node source extension and is
// intentionally broader than constructor spelling: aliases, namespace imports,
// CommonJS factories, and dynamic imports all require an explicit disposition.
const NODE_WS_INVENTORY: Readonly<Record<string, InventoryDisposition>> = Object.freeze({
  'apps/satellite-hub/scripts/psfn-thin-shell.mjs': 'finite-one-shot-cli',
  'apps/satellite-hub/scripts/smoke-ts-hub.mjs': 'non-production-smoke',
  'apps/satellite-hub/src/ts/hub/deepgram-live.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/eidoverse-mcpl-client.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/elevenlabs-stream.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/home-assistant/client.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/server.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/transport-resources.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/voxta-facade.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/pi-client/client.ts': 'bounded-single-client',
  'apps/satellite-hub/src/ts/pi-client/relay-client.ts': 'bounded-single-client',
  'scripts/chat-cockpit-smoke.mjs': 'non-production-smoke',
  'scripts/smoke-docker/evidence.mjs': 'non-production-smoke',
  'src/boundary/gateway/fleet-sso-router.ts': 'bounded-acceptor',
  'src/boundary/gateway/session-integrity-worker-source.ts': 'bounded-single-client',
  'src/boundary/gateway/transport.ts': 'preexisting-gateway-owner',
  'src/channels/api/companion-display.ts': 'bounded-single-client',
  'src/channels/api/companion-ui-websocket.ts': 'bounded-acceptor',
  'src/channels/api/voice-websocket.ts': 'separate-api-voice-bead',
  'src/operator/garden/server-telemetry-transport.ts': 'bounded-acceptor',
  'src/operator/garden/transport-client.ts': 'bounded-acceptor',
  'src/shared/net/bounded-websocket-output.ts': 'bounded-owner-support',
});

describe('production Node WebSocket inventory', () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('classifies every ws module dependency and routes newly bounded paths through one owner', () => {
    const discovered = discoverNodeWebSocketModules({
      rootDir: process.cwd(),
      sourceRoots: ['.'],
    });
    expect(discovered).toEqual(Object.keys(NODE_WS_INVENTORY).sort());

    for (const [path, disposition] of Object.entries(NODE_WS_INVENTORY)) {
      if (disposition !== 'bounded-acceptor' && disposition !== 'bounded-single-client') continue;
      const source = readFileSync(join(process.cwd(), path), 'utf8');
      expect(source, `${path} must disable unowned automatic pong`).toMatch(/autoPong:\s*false/u);
      expect(source, `${path} must impose a finite inbound frame budget`).toMatch(/maxPayload:/u);
      expect(source, `${path} must route output through its finite owner`)
        .toMatch(/BoundedWebSocketOutput|ProviderSocketOutput|writeOutput/u);
      if (disposition === 'bounded-acceptor') {
        expect(source, `${path} must impose finite connection admission`).toMatch(/maxConnections/u);
      }
    }
  });

  it('finds aliased and factory-loaded ws dependencies across every production extension', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'node-ws-inventory-'));
    temporaryDirectories.push(rootDir);
    const fixtureRoot = join(rootDir, 'runtime');
    mkdirSync(fixtureRoot);
    const fixtures: Readonly<Record<string, string>> = {
      'alias.ts': "import Original from 'ws'; const Alias = Original; new Alias('ws://local');",
      'factory.tsx': "import * as sockets from 'ws'; const make = () => new sockets.WebSocket('ws://local');",
      'require.js': "const { WebSocket: Alias } = require('ws'); new Alias('ws://local');",
      'loader.mjs': "import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); const Socket = load('ws'); Socket.createWebSocketStream?.();",
      'encoded.ts': String.raw`import { WebSocket } from "w\x73";`,
      'embedded.ts': "const worker = `import { WebSocket } from 'ws';`;",
      'dynamic.cjs': "async function make() { const socketFactory = await import('ws'); return socketFactory; }",
    };
    for (const [name, source] of Object.entries(fixtures)) {
      writeFileSync(join(fixtureRoot, name), source);
    }

    const discovered = discoverNodeWebSocketModules({ rootDir, sourceRoots: ['runtime'] });
    expect(discovered).toEqual(Object.keys(fixtures).map(name => `runtime/${name}`).sort());
    expect(discovered.filter(path => !(path in NODE_WS_INVENTORY))).toEqual(discovered);
  });
});
