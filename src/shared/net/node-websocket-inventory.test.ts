import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

type InventoryDisposition =
  | 'bounded-acceptor'
  | 'bounded-single-client'
  | 'preexisting-gateway-owner'
  | 'preexisting-hub-owner'
  | 'separate-api-voice-bead';

// Literal Node `ws` construction only. Satellite Device Studio uses the browser
// DOM transport, test-support is non-production, and the global WHATWG Deepgram
// connector belongs to the separately-scoped API voice transport review.
const NODE_WS_INVENTORY: Readonly<Record<string, InventoryDisposition>> = Object.freeze({
  'apps/satellite-hub/src/ts/hub/companion-browser-bridge.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/deepgram-live.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/eidoverse-mcpl-client.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/elevenlabs-stream.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/home-assistant/client.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/server.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/hub/voxta-facade.ts': 'preexisting-hub-owner',
  'apps/satellite-hub/src/ts/pi-client/client.ts': 'bounded-single-client',
  'apps/satellite-hub/src/ts/pi-client/relay-client.ts': 'bounded-single-client',
  'src/boundary/gateway/fleet-sso-router.ts': 'bounded-acceptor',
  'src/boundary/gateway/session-integrity-worker-source.ts': 'bounded-single-client',
  'src/boundary/gateway/transport.ts': 'preexisting-gateway-owner',
  'src/channels/api/companion-ui-websocket.ts': 'bounded-acceptor',
  'src/channels/api/voice-websocket.ts': 'separate-api-voice-bead',
  'src/operator/garden/server-telemetry-transport.ts': 'bounded-acceptor',
  'src/operator/garden/transport-client.ts': 'bounded-acceptor',
});

function productionTypescriptFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'test-support') files.push(...productionTypescriptFiles(path));
      continue;
    }
    if (entry.name.endsWith('.ts')
      && !entry.name.endsWith('.test.ts')
      && !entry.name.endsWith('.spec.ts')) files.push(path);
  }
  return files;
}

describe('production Node WebSocket inventory', () => {
  it('classifies every ws constructor and routes newly bounded paths through one owner', () => {
    const roots = ['src', 'apps/satellite-hub/src/ts'];
    const discovered = roots.flatMap(root => productionTypescriptFiles(join(process.cwd(), root)))
      .filter(path => /new WebSocket(?:Server)?\s*\(/u.test(readFileSync(path, 'utf8')))
      .map(path => relative(process.cwd(), path).replaceAll('\\', '/'))
      .sort();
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
});
