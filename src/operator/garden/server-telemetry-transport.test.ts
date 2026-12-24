import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { parseEmbodimentAction } from '../../shared/contracts/embodiment-action.js';
import { EventBus, type ExternalTelemetryEvent } from '../../shared/event-bus.js';
import {
  AdminServerTelemetryTransport,
  sanitizeExternalTelemetryIngested,
  sanitizeGardenQueueChanged,
} from './server-telemetry-transport.js';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';

function telemetryEvent(payload: Record<string, unknown>): ExternalTelemetryEvent {
  return {
    id: 'ext-1',
    source: 'sensor-a',
    eventType: 'external.telemetry.status',
    payload,
    occurredAt: '2026-07-09T12:00:00.000Z',
    receivedAt: '2026-07-09T12:00:01.000Z',
    nonce: 'nonce-12345678',
    scope: 'presence',
    channelId: 'ops-room',
    auth: {
      principalId: 'api-key-a',
      principalMode: 'api_key',
      satelliteScoped: true,
    },
  };
}

describe('sanitizeExternalTelemetryIngested (Sprint-10 H5 defense-in-depth)', () => {
  it('projects a legit payload to the allowlisted, scalar field set', () => {
    const sanitized = sanitizeExternalTelemetryIngested(
      telemetryEvent({ satelliteId: 'sat-a', present: true, confidence: 0.9 }),
    );

    expect(sanitized).toMatchObject({
      id: 'ext-1',
      source: 'sensor-a',
      eventType: 'external.telemetry.status',
      occurredAt: '2026-07-09T12:00:00.000Z',
      receivedAt: '2026-07-09T12:00:01.000Z',
      scope: 'presence',
      channelId: 'ops-room',
      auth: { principalId: 'api-key-a', principalMode: 'api_key', satelliteScoped: true },
      payload: { satelliteId: 'sat-a', present: true, confidence: 0.9 },
    });
    expect(sanitized.payloadTruncated).toBeUndefined();
  });

  it('never forwards a raw biometric blob verbatim', () => {
    const sanitized = sanitizeExternalTelemetryIngested(
      telemetryEvent({
        present: true,
        faceVector: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
        image: 'data:image/png;base64,AAAA',
        claim: { hubIdentityId: 'hub-1', confidence: 0.8 },
      }),
    );

    const payload = sanitized.payload as Record<string, unknown>;
    // Scalar-only projection: nested object (claim), array (faceVector), and
    // biometric/media keys are all stripped.
    expect(payload).toEqual({ present: true });
    expect(payload.faceVector).toBeUndefined();
    expect(payload.image).toBeUndefined();
    expect(payload.claim).toBeUndefined();
    expect(sanitized.payloadTruncated).toBe(true);
  });

  it('truncates oversized string fields rather than forwarding them', () => {
    const huge = 'x'.repeat(4096);
    const sanitized = sanitizeExternalTelemetryIngested(telemetryEvent({ detail: huge }));
    const payload = sanitized.payload as Record<string, unknown>;
    expect(typeof payload.detail).toBe('string');
    expect((payload.detail as string).length).toBeLessThan(huge.length);
    expect((payload.detail as string).length).toBeLessThanOrEqual(257);
  });
});

describe('sanitizeGardenQueueChanged', () => {
  it('projects queue refresh events to a coarse signal with no queue contents', () => {
    const sanitized = sanitizeGardenQueueChanged({
      queue: 'contact-approvals',
      timestamp: 1_789_000_000_000,
      entryId: 'private-entry-id',
      preview: 'private message text',
    } as never);

    expect(sanitized).toEqual({ queue: 'contact-approvals' });
  });
});

async function openTelemetryHarness(): Promise<{
  eventBus: EventBus;
  server: Server;
  transport: AdminServerTelemetryTransport;
  open(): Promise<WebSocket>;
}> {
  const eventBus = new EventBus();
  const transport = new AdminServerTelemetryTransport(eventBus, () => true);
  const server = createServer();
  server.on('upgrade', (request, socket, head) => transport.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing telemetry test address');
  return {
    eventBus,
    server,
    transport,
    async open() {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/admin/events`);
      await once(socket, 'open');
      return socket;
    },
  };
}

function usageTelemetry(content: string) {
  return {
    message: {
      id: 'msg-output-boundary', channelId: 'test-channel', channelType: 'terminal',
      authorId: 'user-1', authorName: 'Tester', content, timestamp: new Date(),
    },
    usage: {
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
      llmCalls: 1, toolCalls: 0, contextUtilization: 1, estimatedCostUsd: 0,
    },
  };
}

describe('AdminServerTelemetryTransport events', () => {
  it('shows what her body does and whether she chose it', async () => {
    const harness = await openTelemetryHarness();
    const socket = await harness.open();
    try {
      const shown = once(socket, 'message');
      const action = parseEmbodimentAction({
        id: '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10',
        provenance: 'automatic',
        expression: 'joy',
        intensity: 0.6,
        holdMs: 12_000,
        timestamp: '2026-01-02T03:04:05.000Z',
      });
      await harness.eventBus.emit('agent.embodiment.action', action);
      const [raw] = await shown;
      expect(JSON.parse(raw.toString())).toMatchObject({ type: 'agent.embodiment.action', data: action });
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => harness.transport.close(resolve));
      await new Promise<void>(resolve => harness.server.close(() => resolve()));
    }
  });
});

describe('AdminServerTelemetryTransport output ownership', () => {
  it('closes one over-budget telemetry socket and admits a fresh client', async () => {
    const harness = await openTelemetryHarness();
    const pressured = await harness.open();
    try {
      const closed = once(pressured, 'close');
      await harness.eventBus.emit(
        'agent.turn.usage',
        usageTelemetry('x'.repeat(WEBSOCKET_OUTPUT_LIMITS.maxPendingBytes)),
      );
      await closed;

      const recovered = await harness.open();
      try {
        const message = once(recovered, 'message');
        await harness.eventBus.emit('agent.turn.usage', usageTelemetry('bounded recovery'));
        const [raw] = await message;
        expect(JSON.parse(raw.toString())).toMatchObject({ type: 'agent.turn.usage' });
      } finally {
        recovered.terminate();
      }
    } finally {
      pressured.terminate();
      await new Promise<void>(resolve => harness.transport.close(resolve));
      await new Promise<void>(resolve => harness.server.close(() => resolve()));
    }
  });

  it('admits the exact socket population, rejects one over, and releases terminal charges', async () => {
    const harness = await openTelemetryHarness();
    const admitted: WebSocket[] = [];
    try {
      admitted.push(...await Promise.all(Array.from(
        { length: WEBSOCKET_OUTPUT_LIMITS.maxConnections },
        () => harness.open(),
      )));

      const address = harness.server.address();
      if (!address || typeof address === 'string') throw new Error('missing telemetry test address');
      const excess = new WebSocket(`ws://127.0.0.1:${address.port}/api/admin/events`);
      excess.on('error', () => undefined);
      const status = await new Promise<number | undefined>(resolve => {
        excess.once('unexpected-response', (_request, response) => {
          resolve(response.statusCode);
          response.destroy();
        });
      });
      expect(status).toBe(503);

      const released = admitted.pop();
      if (!released) throw new Error('missing admitted telemetry socket');
      const terminal = once(released, 'close');
      released.terminate();
      await terminal;

      const recovered = await harness.open();
      admitted.push(recovered);
      const message = once(recovered, 'message');
      await harness.eventBus.emit('agent.turn.usage', usageTelemetry('capacity recovered'));
      const [raw] = await message;
      expect(JSON.parse(raw.toString())).toMatchObject({ type: 'agent.turn.usage' });
    } finally {
      await Promise.all(admitted.map(async socket => {
        if (socket.readyState === WebSocket.CLOSED) return;
        const closed = once(socket, 'close');
        socket.terminate();
        await closed;
      }));
      await new Promise<void>(resolve => harness.transport.close(resolve));
      await new Promise<void>(resolve => harness.transport.close(resolve));
      await new Promise<void>(resolve => harness.server.close(() => resolve()));
    }
  }, 20_000);
});
