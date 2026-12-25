import { once } from 'node:events';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { parseSatelliteRegistryConfig } from '../backplane/satellite-registry.js';
import { deriveApiKeyPrincipalId } from '../backplane/http/auth.js';
import { CompanionEventRelay } from '../backplane/companion-relay/relay.js';
import { EventBus } from '../../shared/event-bus.js';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';
import { CompanionUiWebSocketAdapter } from './companion-ui-websocket.js';

// Raw Hub-proxied browser upgrades bypass the ws server, so the adapter must
// still count them against its socket population and tear them down on stop.

const companionId = '11111111-1111-4111-8111-111111111111';
const canonicalOrigin = 'http://127.0.0.1:10183';
const satelliteKey = 'satellite-key-with-more-than-sixteen-characters';

function port(server: Server | ReturnType<typeof createTcpServer>): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test socket');
  return address.port;
}

function upgrade(gatewayPort: number): Socket {
  const socket = connect(gatewayPort, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write([
    `GET /companion-ui/companions/${companionId}/ws HTTP/1.1`,
    'Host: 127.0.0.1:10183',
    `Origin: ${canonicalOrigin}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    '', '',
  ].join('\r\n'));
  return socket;
}

describe('Companion UI Hub-proxied browser upgrades', () => {
  it('share the finite socket population and close on adapter stop', async () => {
    // A Hub that accepts the upstream leg and never answers keeps every proxied
    // upgrade open, which is the pressure an unauthenticated browser can apply.
    const hubSockets = new Set<Socket>();
    let hubConnections = 0;
    const hub = createTcpServer(socket => {
      hubConnections += 1;
      hubSockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => hubSockets.delete(socket));
      socket.resume();
    });
    hub.listen(0, '127.0.0.1');
    await once(hub, 'listening');

    const adapter = new CompanionUiWebSocketAdapter({
      canonicalOrigin,
      browserHubOrigin: `http://127.0.0.1:${port(hub)}`,
      browserHubTimeoutMs: 60_000,
      guestMode: 'explicit',
      satelliteApiKeys: [satelliteKey],
      satelliteRegistry: parseSatelliteRegistryConfig({
        schemaVersion: 1,
        enabled: true,
        satellites: [{
          satelliteId: 'office', displayName: 'Office', mobility: 'static', placeId: 'office',
          endpoints: [{
            endpointId: 'display', displayName: 'Display', claimTypes: ['hub-device'],
            promptChannelType: 'satellite_hub',
            auth: { mode: 'api_key', apiKeyPrincipalIds: [deriveApiKeyPrincipalId(satelliteKey)] },
            defaultIdentity: {
              authorId: 'legacy', authorName: 'Legacy', canonicalContactId: 'legacy-contact', channelPrivacy: 'private',
            },
            maxCapabilities: ['text'],
            telemetryScopes: ['status'],
            hubDeviceEnrollment: { deviceId: 'display', enrollmentVersion: 1, enrollmentStatus: 'active' },
          }],
        }],
      }),
      hubDeviceIngress: { admit: vi.fn() } as never,
      eventRelay: new CompanionEventRelay({
        eventBus: new EventBus(),
        defaultCompanionId: companionId,
        approvalBindingOf: () => ({ companionId }),
      }),
      authorityPollMs: 60_000,
    });
    const gateway = createHttpServer();
    gateway.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');

    const clients: Socket[] = [];
    try {
      for (let index = 0; index < WEBSOCKET_OUTPUT_LIMITS.maxConnections; index += 1) {
        clients.push(upgrade(port(gateway)));
      }
      await vi.waitFor(() => expect(hubSockets.size).toBe(WEBSOCKET_OUTPUT_LIMITS.maxConnections), { timeout: 10_000 });

      const excess = upgrade(port(gateway));
      let reply = '';
      excess.on('data', chunk => { reply += chunk.toString('latin1'); });
      await once(excess, 'close');
      expect(reply.startsWith('HTTP/1.1 503 Service Unavailable')).toBe(true);
      expect(hubConnections).toBe(WEBSOCKET_OUTPUT_LIMITS.maxConnections);

      const closed = clients.map(async client => { if (!client.destroyed) await once(client, 'close'); });
      await adapter.stop();
      await Promise.all(closed);
      await vi.waitFor(() => expect(hubSockets.size).toBe(0));

      const afterStop = upgrade(port(gateway));
      let stoppedReply = '';
      afterStop.on('data', chunk => { stoppedReply += chunk.toString('latin1'); });
      await once(afterStop, 'close');
      expect(stoppedReply.startsWith('HTTP/1.1 503')).toBe(true);
      expect(hubConnections).toBe(WEBSOCKET_OUTPUT_LIMITS.maxConnections);
    } finally {
      for (const client of clients) client.destroy();
      await adapter.stop();
      gateway.closeAllConnections();
      for (const socket of hubSockets) socket.destroy();
      await Promise.all([
        new Promise<void>(resolve => gateway.close(() => resolve())),
        new Promise<void>(resolve => hub.close(() => resolve())),
      ]);
    }
  });
});
