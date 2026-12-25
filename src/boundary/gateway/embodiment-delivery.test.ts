import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachCompanionEventForwarder } from '../../channels/backplane/companion-relay/agent-forwarder.js';
import { CompanionEventRelay } from '../../channels/backplane/companion-relay/relay.js';
import { CompanionBody } from '../../core/embodiment/body.js';
import { createEmbodyTool } from '../../core/embodiment/embody-tool.js';
import {
  companionEventKindsForScopes,
  type CompanionEventEnvelope,
} from '../../shared/contracts/companion-relay.js';
import type { EmbodimentActionPayload } from '../../shared/contracts/embodiment-action.js';
import type { SatelliteTelemetryScope } from '../../shared/contracts/satellite-registry.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId, type CompanionId } from '../../shared/routing/companion-id.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import type { GatewayAuditStorePort } from './audit-port.js';
import { GatewayClient } from './client.js';
import { deriveCompanionAuthToken } from './companion-auth.js';
import { GatewayServer } from './server.js';
import { createSocketClient } from './transport.js';

// The whole way of an embodiment action, over a real Unix socket: her tool or her
// feeling, agent bus, forwarder, JSON-RPC, validation at the gateway, gateway
// bus, relay, screen.

const HER = createCompanionId('11111111-1111-4111-8111-111111111111');
const OTHER = createCompanionId('22222222-2222-4222-8222-222222222222');
const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };

function action(overrides: Partial<EmbodimentActionPayload> = {}): EmbodimentActionPayload {
  return {
    id: randomUUID(),
    provenance: 'chosen',
    expression: 'joy',
    intensity: 0.7,
    gesture: 'wave',
    holdMs: 6_000,
    timestamp: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
}

describe('embodiment.action delivery', () => {
  let server: GatewayServer;
  let relay: CompanionEventRelay;
  let socketPath: string;
  let cleanups: Array<() => void>;

  /** A gateway for these companions. Like `main.ts`, a single one is known to the relay and not to the socket. */
  function startGateway(...companions: [CompanionId, ...CompanionId[]]): void {
    cleanups = [];
    socketPath = join(tmpdir(), `embody-${randomUUID()}.sock`);
    const gatewayBus = new EventBus();
    const single = companions.length === 1;
    relay = new CompanionEventRelay({
      eventBus: gatewayBus,
      ...(single ? { defaultCompanionId: companions[0] } : {}),
    });
    const auditStore: GatewayAuditStorePort = {
      append: async () => 1,
      complete: async () => undefined,
      recordSummary: async () => 1,
      createSummaryHook: () => async () => undefined,
      enforceRotation: async () => undefined,
      getRecent: async () => [],
      getByMethod: async () => [],
      getApprovalEvents: async () => [],
      count: async () => 0,
    };
    server = new GatewayServer({
      socketPath,
      llmProvider: fromAny({ stream: vi.fn(), complete: vi.fn() }),
      embeddingService: fromAny({ embed: vi.fn(), embedBatch: vi.fn(), dims: 8 }),
      discordAdapter: fromAny({ id: 'discord', outbound: { textChunkLimit: 2_000, sendText: vi.fn() } }),
      policyConfig: { workspacePath: '/workspace' },
      sessionHmacKeyring: KEYRING,
      wyomingShardRouting: { enabled: false },
      eventBus: gatewayBus,
      auditStore,
      intakeScreeningMode: 'shadow',
      ...(single ? { intakeScreening: testShadowIntakeScreening() } : {
        intakeScreeningProvider: testShadowIntakeScreening,
        visionIntakeProvider: () => null,
        multiCompanion: {
          enabled: true,
          fleetCompanionIds: companions,
          channelRouting: {},
          discordAccounts: {},
          pluginAccounts: {},
          personalWorkspaceByCompanionId: Object.fromEntries(companions.map(id => [id, `/workspace/${id}`])),
        },
      }),
      embodimentScreens: companionId => relay.embodimentScreens(companionId),
    });
    server.start();
  }

  async function stopGateway(): Promise<void> {
    for (const cleanup of cleanups.reverse()) cleanup();
    relay.stop();
    await server.stop();
  }

  beforeEach(() => { startGateway(HER, OTHER); });
  afterEach(stopGateway);

  async function connectAgent(companionId?: CompanionId): Promise<{ bus: EventBus; client: GatewayClient }> {
    const client = new GatewayClient(await createSocketClient({ socketPath }), 16, {
      ...(companionId ? {
        companionId,
        companionAuthToken: deriveCompanionAuthToken(companionId, 'agent', KEYRING),
      } : {}),
      keepaliveIntervalMs: 60_000,
    });
    cleanups.push(() => client.destroy());
    await client.identifyAsAgent();
    await client.declareRuntimeReady();
    const bus = new EventBus();
    cleanups.push(attachCompanionEventForwarder({ eventBus: bus, publisher: client }));
    return { bus, client };
  }

  function openScreen(
    companionId: CompanionId,
    scopes: readonly SatelliteTelemetryScope[],
    embodiment = true,
    channelId?: string,
  ): { received: CompanionEventEnvelope[]; close: () => void } {
    const received: CompanionEventEnvelope[] = [];
    const close = relay.subscribe({
      companionId,
      allowedKinds: companionEventKindsForScopes(scopes, { embodiment }),
      ...(channelId ? { channelId } : {}),
      onEvent: envelope => { received.push(envelope); },
    });
    return { received, close };
  }

  it('reaches only a screen of the same companion that holds the emotion scope and asked for it', async () => {
    const her = await connectAgent(HER);
    const other = await connectAgent(OTHER);
    const screen = openScreen(HER, ['emotion']);
    const withoutScope = openScreen(HER, ['approvals', 'artifacts', 'tool_activity']);
    const withoutCapability = openScreen(HER, ['emotion', 'tool_activity'], false);
    const otherScreen = openScreen(OTHER, ['emotion', 'tool_activity']);

    const sent = action();
    await her.bus.emit('agent.embodiment.action', fromAny({
      ...sent,
      reason: 'private words',
      channelId: 'private-room',
    }));
    await vi.waitFor(() => expect(screen.received).toHaveLength(1));
    // A second event on the same connection arrives after the first, so the
    // screens below had their chance to receive the embodiment action.
    await her.bus.emit('agent.tool.start', { channelId: 'room', toolCallId: 'call-1', toolName: 'embody' });
    await vi.waitFor(() => expect(withoutScope.received).toHaveLength(1));

    expect(screen.received).toEqual([{
      kind: 'embodiment.action',
      payload: sent,
      companionId: HER,
      emittedAt: expect.any(String),
    }]);
    expect(withoutScope.received.map(envelope => envelope.kind)).toEqual(['tool.activity']);
    expect(withoutCapability.received.map(envelope => envelope.kind)).toEqual(['tool.activity']);
    expect(otherScreen.received).toEqual([]);

    await other.bus.emit('agent.embodiment.action', action({ expression: 'sadness' }));
    await vi.waitFor(() => expect(otherScreen.received).toHaveLength(1));
    expect(otherScreen.received[0]!.companionId).toBe(OTHER);
    expect(screen.received).toHaveLength(1);
  });

  it('shows what she chooses and how she feels, and tells her honestly whether a screen is there', async () => {
    const her = await connectAgent(HER);
    const embody = createEmbodyTool({
      body: new CompanionBody(her.bus),
      motions: { list: () => [] },
      screens: () => her.client.embodimentScreens(),
    });
    const text = async (params: Record<string, unknown>): Promise<string> => (
      JSON.stringify((await embody.execute('call-1', params)).content)
    );
    openScreen(OTHER, ['emotion']);
    expect(await text({ gesture: 'shrug', hold_seconds: 0.5 }))
      .toContain('No screen that can show it was connected at that moment');
    await new Promise(resolve => { setTimeout(resolve, 600); });

    const screen = openScreen(HER, ['emotion']);
    expect(await text({ expression: 'amusement', gesture: 'laugh', hold_seconds: 0.5 }))
      .toContain('One screen that can show it was connected at that moment.');
    await her.bus.emit('agent.emotion.snapshot', {
      trigger: 'post_turn',
      vad: { valence: 0.7, arousal: 0.5, dominance: 0.2 },
      mood: { valence: 0.3, arousal: 0.2, dominance: 0.1 },
      discrete: { joy: 0.8 },
      confidence: 0.8,
      channelId: 'private-room',
      timestamp: Date.now(),
    });

    // Her choice comes first and holds for half a second. Her feeling is known
    // to the screen in the meantime, but shows on her only after that.
    await vi.waitFor(() => expect(screen.received).toHaveLength(3), { timeout: 5_000 });
    expect(screen.received).toEqual([
      expect.objectContaining({
        kind: 'embodiment.action',
        payload: expect.objectContaining({
          provenance: 'chosen', expression: 'amusement', gesture: 'laugh', holdMs: 500,
        }),
      }),
      expect.objectContaining({ kind: 'emotion.snapshot' }),
      expect.objectContaining({
        kind: 'embodiment.action',
        payload: expect.objectContaining({ provenance: 'automatic', expression: 'joy' }),
      }),
    ]);
    // Unlike the snapshot, the action does not say where the feeling came from.
    const [chosen, , automatic] = screen.received;
    expect(JSON.stringify([chosen, automatic])).not.toContain('private-room');
  });

  it('does both in a gateway with one companion, whose agent does not name itself', async () => {
    await stopGateway();
    startGateway(HER);
    const { bus, client } = await connectAgent();
    expect(await client.embodimentScreens()).toBe(0);

    const screen = openScreen(HER, ['emotion']);
    expect(await client.embodimentScreens()).toBe(1);
    const sent = action();
    await bus.emit('agent.embodiment.action', sent);
    await vi.waitFor(() => expect(screen.received).toHaveLength(1));
    expect(screen.received[0]).toMatchObject({ kind: 'embodiment.action', payload: sent, companionId: HER });
  });

  it('refuses a malformed action at the gateway even when the agent process sends it', async () => {
    const her = await connectAgent(HER);
    const screen = openScreen(HER, ['emotion']);
    her.client.publishCompanionEvent(fromAny({
      kind: 'embodiment.action',
      payload: { ...action(), expression: 'words she never chose' },
    }));
    const valid = action({ expression: 'relief' });
    her.client.publishCompanionEvent({ kind: 'embodiment.action', payload: valid });
    await vi.waitFor(() => expect(screen.received).toHaveLength(1));
    expect(screen.received[0]!.payload).toEqual(valid);
  });

  // Anna and Ben each have a thread with her. In Ben's she must not read what Anna has open.
  it('tells the agent how many screens show her body, and nothing else about them or about another companion', async () => {
    const her = await connectAgent(HER);
    openScreen(OTHER, ['emotion']);
    openScreen(HER, ['tool_activity']);
    openScreen(HER, ['emotion'], false);
    expect(await her.client.embodimentScreens()).toBe(0);

    const anna = openScreen(HER, ['emotion'], true, 'thread-of-anna');
    openScreen(HER, ['emotion'], true, 'thread-of-ben');
    expect(await her.client.embodimentScreens()).toBe(2);
    anna.close();
    expect(await her.client.embodimentScreens()).toBe(1);
  });

  it('takes nothing but a number for the answer', async () => {
    const her = await connectAgent(HER);
    for (const answer of [['a phone'], -1, 1.5]) {
      vi.spyOn(relay, 'embodimentScreens').mockReturnValueOnce(fromAny(answer));
      await expect(her.client.embodimentScreens()).rejects.toThrow('number of screens');
    }
  });
});
