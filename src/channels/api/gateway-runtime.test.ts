import { describe, expect, it, vi } from 'vitest';
import { GatewayApiRuntime, computeGatewayChatRequestTimeoutMs } from './gateway-runtime.js';
import type { ApiRuntimeChatRequest } from './types.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SatelliteRegistryConfig } from '../../shared/contracts/satellite-registry.js';
import type { ExternalTelemetryEvent } from '../../shared/event-bus.js';

const TELEMETRY_COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');

function createTelemetryRegistry(options: {
  enabled?: boolean;
  sharedDevice?: boolean;
} = {}): SatelliteRegistryConfig {
  const enabled = options.enabled ?? true;
  const sharedDevice = options.sharedDevice ?? true;
  return {
    schemaVersion: 1,
    enabled,
    satellites: [{
      satelliteId: 'sat-1',
      displayName: 'Kitchen',
      mobility: 'static',
      ...(sharedDevice
        ? {
            sharedDevice: {
              primaryCompanionId: TELEMETRY_COMPANION,
              observationRecipients: [{
                companionId: TELEMETRY_COMPANION,
                scopes: ['presence'],
              }],
              emanationMemberIds: [TELEMETRY_COMPANION],
              responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
            },
          }
        : {}),
      endpoints: [{
        endpointId: 'sensor',
        displayName: 'Sensor',
        claimTypes: ['telemetry'],
        promptChannelType: 'api',
        auth: { mode: 'api_key', apiKeyPrincipalIds: ['sensor-key'] },
        defaultIdentity: {
          authorId: 'sensor',
          authorName: 'Sensor',
          canonicalContactId: 'contact-partner',
          channelPrivacy: 'private',
        },
        maxCapabilities: ['telemetry', 'presence'],
        telemetryScopes: ['presence'],
      }],
    }],
  };
}

function createTelemetryEvent(
  overrides: Partial<ExternalTelemetryEvent> = {},
): ExternalTelemetryEvent {
  return {
    id: 'event-1',
    source: 'sat-1',
    eventType: 'external.telemetry.status',
    payload: { satelliteId: 'sat-1', present: true },
    occurredAt: '2026-07-19T12:00:00.000Z',
    receivedAt: '2026-07-19T12:00:01.000Z',
    nonce: 'nonce-12345678',
    scope: 'presence',
    auth: {
      principalId: 'sensor-key',
      principalMode: 'api_key',
      satelliteScoped: false,
    },
    ...overrides,
  };
}

function createTelemetryRuntime(registry: SatelliteRegistryConfig) {
  const requestAgent = vi.fn(async () => ({
    ok: true as const,
    response: {
      ok: true as const,
      id: 'event-1',
      acceptedEventType: 'external.telemetry.status',
    },
  }));
  const requestCompanionAgent = vi.fn();
  const runtime = new GatewayApiRuntime({
    requestAgent,
    requestCompanionAgent,
    subscribeApiStream: vi.fn(() => () => {}),
  }, {
    satelliteRegistryProvider: () => registry,
  });
  return { requestAgent, requestCompanionAgent, runtime };
}

function createChatRequest(): ApiRuntimeChatRequest {
  return {
    request: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    },
    principal: { id: 'principal-1', mode: 'api_key' },
    headers: { 'x-session-id': 'session-1' },
  };
}

describe('GatewayApiRuntime', () => {
  it('routes normalized shared-satellite observations to exact recipients, never the generic agent', async () => {
    const primary = createCompanionId('11111111-1111-4111-8111-111111111111');
    const productivity = createCompanionId('22222222-2222-4222-8222-222222222222');
    const requestAgent = vi.fn();
    const observationAudit = vi.fn(async () => undefined);
    const requestCompanionAgent = vi.fn(async () => ({
      ok: true as const,
      response: {
        ok: true as const,
        id: 'event-1',
        acceptedEventType: 'external.telemetry.status',
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent,
      requestCompanionAgent,
      subscribeApiStream: vi.fn(() => () => {}),
    }, {
      satelliteRegistryProvider: () => ({
        schemaVersion: 1,
        enabled: true,
        productivityCompanionId: productivity,
        satellites: [{
          satelliteId: 'sat-1',
          displayName: 'Kitchen',
          mobility: 'static',
          placeId: 'kitchen',
          sharedDevice: {
            primaryCompanionId: primary,
            observationRecipients: [
              { companionId: primary, scopes: ['presence'] },
              { companionId: productivity, scopes: ['presence'] },
            ],
            emanationMemberIds: [primary],
            responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
          },
          endpoints: [{
            endpointId: 'sensor',
            displayName: 'Sensor',
            claimTypes: ['telemetry'],
            promptChannelType: 'api',
            auth: { mode: 'api_key', apiKeyPrincipalIds: ['sensor-key'] },
            defaultIdentity: {
              authorId: 'sensor',
              authorName: 'Sensor',
              canonicalContactId: 'contact-partner',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['telemetry', 'presence'],
            telemetryScopes: ['presence'],
          }],
        }],
      }),
      observationAudit,
      now: () => 1_000,
    });

    await runtime.handleTelemetryIngest({
      id: 'event-1',
      source: 'sat-1',
      eventType: 'external.telemetry.status',
      payload: { satelliteId: 'sat-1', present: true, rawRoomDetail: 'strip me' },
      occurredAt: '2026-07-19T12:00:00.000Z',
      receivedAt: '2026-07-19T12:00:01.000Z',
      nonce: 'nonce-12345678',
      scope: 'presence',
      auth: {
        principalId: 'sensor-key',
        principalMode: 'api_key',
        satelliteScoped: false,
      },
    });

    expect(requestAgent).not.toHaveBeenCalled();
    expect(requestCompanionAgent).toHaveBeenCalledTimes(2);
    expect(requestCompanionAgent).toHaveBeenNthCalledWith(
      2,
      productivity,
      'api.telemetry.ingest',
      {
        event: expect.objectContaining({
          payload: { satelliteId: 'sat-1', placeId: 'kitchen', present: true },
        }),
      },
    );
    expect(observationAudit).toHaveBeenCalledTimes(2);
    expect(observationAudit).toHaveBeenNthCalledWith(2, {
      satelliteId: 'sat-1',
      companionId: productivity,
      scope: 'presence',
      eventId: 'event-1',
      timestamp: 1_000,
    });
  });

  it('routes telemetry generically when the satellite registry is disabled', async () => {
    const { requestAgent, requestCompanionAgent, runtime } = createTelemetryRuntime(
      createTelemetryRegistry({ enabled: false }),
    );
    const telemetryEvent = createTelemetryEvent();

    await runtime.handleTelemetryIngest(telemetryEvent);

    expect(requestAgent).toHaveBeenCalledWith('api.telemetry.ingest', { event: telemetryEvent });
    expect(requestCompanionAgent).not.toHaveBeenCalled();
  });

  it('routes registered non-shared satellite presence telemetry generically', async () => {
    const { requestAgent, requestCompanionAgent, runtime } = createTelemetryRuntime(
      createTelemetryRegistry({ sharedDevice: false }),
    );
    const telemetryEvent = createTelemetryEvent();

    await runtime.handleTelemetryIngest(telemetryEvent);

    expect(requestAgent).toHaveBeenCalledWith('api.telemetry.ingest', { event: telemetryEvent });
    expect(requestCompanionAgent).not.toHaveBeenCalled();
  });

  it.each<{
    cause: string;
    type: string;
    event?: Partial<ExternalTelemetryEvent>;
    configure?: (satellite: SatelliteRegistryConfig['satellites'][number]) => void;
  }>([
    {
      cause: 'unregistered satellite',
      type: 'satellite_claim_not_registered',
      event: { source: 'sat-unknown', payload: { satelliteId: 'sat-unknown', present: true } },
    },
    {
      cause: 'unauthenticated origin',
      type: 'satellite_principal_not_allowed',
      event: { auth: undefined },
    },
    {
      cause: 'principal not admitted',
      type: 'satellite_principal_not_allowed',
      event: {
        auth: { principalId: 'another-key', principalMode: 'api_key', satelliteScoped: false },
      },
    },
    {
      cause: 'scope not granted',
      type: 'satellite_capability_not_allowed',
      configure: (satellite) => { satellite.endpoints[0].telemetryScopes = ['location']; },
    },
    {
      cause: 'no observation recipient',
      type: 'satellite_observation_no_recipient',
      configure: (satellite) => { satellite.sharedDevice!.observationRecipients = []; },
    },
  ])('refuses a presence observation instead of acknowledging it: $cause', async ({
    type, event, configure,
  }) => {
    const registry = createTelemetryRegistry();
    configure?.(registry.satellites[0]);
    const { requestAgent, requestCompanionAgent, runtime } = createTelemetryRuntime(registry);

    const result = await runtime.handleTelemetryIngest(createTelemetryEvent(event));

    expect(result).toEqual({
      ok: false,
      error: { status: 403, type, message: expect.any(String) },
    });
    expect(requestAgent).not.toHaveBeenCalled();
    expect(requestCompanionAgent).not.toHaveBeenCalled();
  });

  it.each(['health', 'battery'])('routes registered satellite %s telemetry generically', async (scope) => {
    const { requestAgent, requestCompanionAgent, runtime } = createTelemetryRuntime(
      createTelemetryRegistry(),
    );
    const telemetryEvent = createTelemetryEvent({ scope });

    await runtime.handleTelemetryIngest(telemetryEvent);

    expect(requestAgent).toHaveBeenCalledWith('api.telemetry.ingest', { event: telemetryEvent });
    expect(requestCompanionAgent).not.toHaveBeenCalled();
  });

  it('routes an admitted fleet chat request to the exact companion', async () => {
    const requestAgent = vi.fn();
    const requestCompanionAgent = vi.fn(async () => ({
      ok: true,
      response: {
        content: 'scoped response',
        channelId: 'api:principal-1:session-1',
        inputTokens: 3,
        outputTokens: 2,
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent,
      requestCompanionAgent,
      subscribeApiStream: vi.fn(() => () => {}),
    });

    const result = await runtime.handleChatCompletion({
      ...createChatRequest(),
      companionId: '11111111-1111-4111-8111-111111111111',
    });

    expect(result).toMatchObject({
      ok: true,
      response: { content: 'scoped response' },
    });
    expect(requestAgent).not.toHaveBeenCalled();
    expect(requestCompanionAgent).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'api.chat.completion',
      expect.objectContaining({
        requestId: expect.stringMatching(/^api-/),
        request: expect.objectContaining({ model: 'test-model' }),
      }),
      95_000,
    );
  });

  it('binds selected-companion streaming to the same exact companion', async () => {
    const selectedCompanionId = '22222222-2222-4222-8222-222222222222';
    const onDelta = vi.fn();
    const subscribeApiStream = vi.fn(() => () => {});
    const requestCompanionAgent = vi.fn(async () => ({
      ok: true as const,
      response: {
        content: 'selected response',
        channelId: 'api:principal-1:session-1',
        inputTokens: 3,
        outputTokens: 2,
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent: vi.fn(),
      requestCompanionAgent,
      subscribeApiStream,
    });

    await runtime.handleChatCompletion({
      ...createChatRequest(),
      companionId: selectedCompanionId,
      onDelta,
    });

    expect(subscribeApiStream).toHaveBeenCalledWith(
      expect.stringMatching(/^api-/),
      onDelta,
      selectedCompanionId,
    );
    expect(requestCompanionAgent).toHaveBeenCalledWith(
      selectedCompanionId,
      'api.chat.completion',
      expect.any(Object),
      95_000,
    );
  });

  it('lets the answers of a turn wait under its own id, for as long as the turn runs', async () => {
    const held = new Map<string, () => Promise<void>>();
    const mayFinish = async () => undefined;
    const requestAgent = vi.fn(async (_method: string, { requestId }: { requestId: string }) => {
      expect([...held]).toEqual([[requestId, mayFinish]]);
      throw new Error('the agent is gone');
    });
    const runtime = new GatewayApiRuntime({
      requestAgent,
      requestCompanionAgent: vi.fn(),
      subscribeApiStream: vi.fn(() => () => {}),
      holdAnswers: (requestId: string, wait: () => Promise<void>) => {
        held.set(requestId, wait);
        return () => held.delete(requestId);
      },
    });

    await expect(runtime.handleChatCompletion({ ...createChatRequest(), mayFinish })).rejects.toThrow('the agent is gone');
    expect(requestAgent).toHaveBeenCalledOnce();
    expect(held.size).toBe(0);
  });

  it('listens no longer to a turn that was cancelled before it began', async () => {
    const unsubscribe = vi.fn();
    const runtime = new GatewayApiRuntime({
      requestAgent: vi.fn(async () => ({ cancelled: false })),
      requestCompanionAgent: vi.fn(),
      subscribeApiStream: vi.fn(() => unsubscribe),
    });
    await expect(runtime.handleChatCompletion({
      ...createChatRequest(), onDelta: vi.fn(), signal: AbortSignal.abort('withdrawn'),
    })).resolves.toMatchObject({ ok: false, error: { type: 'request_cancelled' } });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('routes authenticated satellite HTTP chat through shared response arbitration', async () => {
    const primary = createCompanionId('11111111-1111-4111-8111-111111111111');
    const requestAgent = vi.fn();
    const requestCompanionAgent = vi.fn();
    const requestSharedSatelliteChatCompletion = vi.fn(async () => ({
      ok: true as const,
      response: {
        content: 'leased response',
        channelId: 'satellite:voice:session-1',
        inputTokens: 2,
        outputTokens: 2,
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent,
      requestCompanionAgent,
      requestSharedSatelliteChatCompletion,
      cancelSharedSatelliteChatCompletion: vi.fn(),
      subscribeApiStream: vi.fn(() => () => {}),
    }, {
      satelliteRegistryProvider: () => ({
        schemaVersion: 1,
        enabled: true,
        satellites: [{
          satelliteId: 'sat-1',
          displayName: 'Kitchen',
          mobility: 'static',
          sharedDevice: {
            primaryCompanionId: primary,
            observationRecipients: [],
            emanationMemberIds: [primary],
            responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
          },
          endpoints: [{
            endpointId: 'voice',
            displayName: 'Voice',
            claimTypes: ['voice'],
            promptChannelType: 'api',
            auth: { mode: 'api_key', apiKeyPrincipalIds: ['sensor-key'] },
            defaultIdentity: {
              authorId: 'partner',
              authorName: 'Partner',
              canonicalContactId: 'contact-partner',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['audio_input', 'audio_output'],
            telemetryScopes: [],
          }],
        }],
      }),
    });

    const result = await runtime.handleChatCompletion({
      ...createChatRequest(),
      request: { ...createChatRequest().request, stream: false },
      principal: { id: 'sensor-key', mode: 'api_key' },
      headers: {
        'x-psfn-satellite-claim-type': 'voice',
        'x-psfn-satellite-id': 'sat-1',
        'x-psfn-satellite-endpoint-id': 'voice',
        'x-psfn-satellite-session-id': 'session-1',
      },
    });

    expect(result).toMatchObject({ ok: true, response: { content: 'leased response' } });
    expect(requestAgent).not.toHaveBeenCalled();
    expect(requestCompanionAgent).not.toHaveBeenCalled();
    expect(requestSharedSatelliteChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        canonicalContactId: 'contact-partner',
        channelId: 'satellite:voice:session-1',
        satellite: expect.objectContaining({
          satelliteId: 'sat-1',
          sharedDevice: expect.objectContaining({ primaryCompanionId: primary }),
        }),
      }),
    );
  });

  it('pins authenticated Hub-device chat to its server-owned companion authority', async () => {
    const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
    const hubDevicePrincipal = {
      kind: 'hub_device' as const,
      issuer: 'psfn-satellite-hub',
      keyId: 'hub-key',
      deviceId: 'bedroom-device',
      enrollmentVersion: 1,
      enrollmentAssurance: 'device_credential' as const,
      audience: 'https://fleet.example.test',
      companionId,
      sessionId: 'realtime:bedroom-device:session',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      jti: '018f0f10-79b2-4cc7-8c99-0242ac120002',
    };
    const hubDeviceAttachment = {
      attachmentId: '018f0f10-79b2-4cc7-8c99-0242ac120003',
      disposition: 'guest_created' as const,
      deviceActor: {
        kind: 'hub_device' as const,
        principal: hubDevicePrincipal,
        connectionId: 'authenticated-connection',
      },
      actor: { kind: 'guest' as const, companionId },
      channel: {
        source: 'server' as const,
        id: `hub-device:${'a'.repeat(64)}`,
        companionId,
      },
    };
    const requestSharedSatelliteChatCompletion = vi.fn(async () => ({
      ok: true as const,
      response: {
        content: 'awake response',
        channelId: hubDeviceAttachment.channel.id,
        inputTokens: 2,
        outputTokens: 2,
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent: vi.fn(),
      requestCompanionAgent: vi.fn(),
      requestSharedSatelliteChatCompletion,
      subscribeApiStream: vi.fn(() => () => {}),
    }, {
      satelliteRegistryProvider: () => ({
        schemaVersion: 1,
        enabled: true,
        satellites: [{
          satelliteId: 'sat-1',
          displayName: 'Bedroom',
          mobility: 'static',
          sharedDevice: {
            primaryCompanionId: companionId,
            observationRecipients: [],
            emanationMemberIds: [companionId],
            responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
          },
          endpoints: [{
            endpointId: 'voice',
            displayName: 'Voice',
            claimTypes: ['voice'],
            promptChannelType: 'api',
            auth: { mode: 'api_key', apiKeyPrincipalIds: ['sensor-key'] },
            defaultIdentity: {
              authorId: 'partner',
              authorName: 'Partner',
              canonicalContactId: 'contact-partner',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['audio_input', 'audio_output'],
            telemetryScopes: [],
          }],
        }],
      }),
    });

    const result = await runtime.handleChatCompletion({
      ...createChatRequest(),
      request: { ...createChatRequest().request, stream: false },
      principal: { id: 'sensor-key', mode: 'api_key', scope: 'satellite' },
      companionId,
      hubDevicePrincipal,
      hubDeviceAttachment,
      headers: {
        'x-psfn-satellite-claim-type': 'voice',
        'x-psfn-satellite-id': 'sat-1',
        'x-psfn-satellite-endpoint-id': 'voice',
        'x-psfn-satellite-session-id': hubDevicePrincipal.sessionId,
      },
    });

    expect(result).toMatchObject({ ok: true, response: { content: 'awake response' } });
    expect(requestSharedSatelliteChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ explicitHumanInboundCompanionId: companionId }),
    );
  });

  it('treats a verified virtual-space emanation turn as explicit inbound for the shared-device arbiter (rqm6t)', async () => {
    const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
    const requestSharedSatelliteChatCompletion = vi.fn(async () => ({
      ok: true as const,
      response: { content: 'world reply', channelId: 'satellite:world-avatar:eidoverse:abc', inputTokens: 2, outputTokens: 2 },
    }));
    const registry = () => ({
      schemaVersion: 1 as const,
      enabled: true,
      satellites: [{
        satelliteId: 'hub',
        displayName: 'World avatar',
        mobility: 'static' as const,
        placeId: 'eidoverse:commons',
        sharedDevice: {
          primaryCompanionId: companionId,
          observationRecipients: [],
          emanationMemberIds: [companionId],
          responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
        },
        endpoints: [{
          endpointId: 'hub',
          displayName: 'Hub',
          claimTypes: ['world-avatar'],
          promptChannelType: 'satellite.endpoint',
          auth: { mode: 'api_key' as const, apiKeyPrincipalIds: ['hub-key'] },
          defaultIdentity: {
            authorId: 'eidoverse-visitor',
            authorName: 'Eidoverse Visitor',
            canonicalContactId: 'contact-visitor',
            channelPrivacy: 'private' as const,
          },
          maxCapabilities: ['text' as const],
          telemetryScopes: [],
          hubDeviceEnrollment: {
            deviceId: 'world-emanation', enrollmentVersion: 2, enrollmentStatus: 'active' as const, projection: 'virtual_space' as const,
          },
        }],
      }],
    });
    const runtime = new GatewayApiRuntime({
      requestAgent: vi.fn(),
      requestCompanionAgent: vi.fn(),
      requestSharedSatelliteChatCompletion,
      subscribeApiStream: vi.fn(() => () => {}),
    }, { satelliteRegistryProvider: registry });
    const claimHeaders = {
      'x-psfn-satellite-claim-type': 'world-avatar',
      'x-psfn-satellite-id': 'hub',
      'x-psfn-satellite-endpoint-id': 'hub',
      'x-psfn-satellite-session-id': 'eidoverse:abc',
      'x-psfn-satellite-speaker-id': 'nova-kube',
      'x-psfn-satellite-speaker-name': 'Nova (kube)',
      'x-psfn-satellite-speaker-kind': 'ai',
    };
    const emanation = {
      kind: 'virtual_space' as const,
      deviceId: 'world-emanation',
      enrollmentVersion: 2,
      companionId,
      satelliteId: 'hub',
      endpointId: 'hub',
      sessionId: 'eidoverse:abc',
      placeId: 'eidoverse:commons',
      jti: '018f0f10-79b2-4cc7-8c99-0242ac120004',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    };

    // An AI speaker is still explicit inbound: fatigue, not quiet hours, bounds it.
    const result = await runtime.handleChatCompletion({
      ...createChatRequest(),
      request: { ...createChatRequest().request, stream: false },
      principal: { id: 'hub-key', mode: 'api_key', scope: 'satellite' },
      companionId,
      virtualSpaceEmanation: emanation,
      headers: claimHeaders,
    });
    expect(result).toMatchObject({ ok: true, response: { content: 'world reply' } });
    expect(requestSharedSatelliteChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ explicitHumanInboundCompanionId: companionId }),
    );

    // Without the snapshot the same turn is an anonymous shared-satellite turn.
    requestSharedSatelliteChatCompletion.mockClear();
    await runtime.handleChatCompletion({
      ...createChatRequest(),
      request: { ...createChatRequest().request, stream: false },
      principal: { id: 'hub-key', mode: 'api_key', scope: 'satellite' },
      companionId,
      headers: claimHeaders,
    });
    expect(requestSharedSatelliteChatCompletion).toHaveBeenCalledWith(
      expect.not.objectContaining({ explicitHumanInboundCompanionId: companionId }),
    );

    // A snapshot naming a different session is never trusted.
    await expect(runtime.handleChatCompletion({
      ...createChatRequest(),
      request: { ...createChatRequest().request, stream: false },
      principal: { id: 'hub-key', mode: 'api_key', scope: 'satellite' },
      companionId,
      virtualSpaceEmanation: { ...emanation, sessionId: 'eidoverse:other' },
      headers: claimHeaders,
    })).rejects.toThrow(/does not match the resolved satellite claim/);
  });

  it('brokers chat completions and forwards stream deltas', async () => {
    const onDelta = vi.fn();
    let streamListener: ((text: string) => void) | undefined;
    const unsubscribe = vi.fn();
    const requestAgent = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'api.chat.completion') {
        streamListener?.('partial delta');
        expect(params.requestId).toMatch(/^api-/);
        expect(params.performance).toEqual({
          receivedMonotonicAtMs: expect.any(Number),
          receivedTimestampMs: expect.any(Number),
        });
        return {
          ok: true,
          response: {
            content: 'done',
            channelId: 'api:principal-1:session-1',
            inputTokens: 3,
            outputTokens: 2,
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const runtime = new GatewayApiRuntime({
      requestAgent,
      subscribeApiStream: (_requestId, listener) => {
        streamListener = listener;
        return () => {
          unsubscribe();
        };
      },
    });

    const result = await runtime.handleChatCompletion({
      ...createChatRequest(),
      onDelta,
    });

    expect(result).toEqual({
      ok: true,
      response: {
        content: 'done',
        channelId: 'api:principal-1:session-1',
        inputTokens: 3,
        outputTokens: 2,
      },
    });
    expect(onDelta).toHaveBeenCalledWith('partial delta');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('sends cancellation to the agent when the request aborts', async () => {
    const controller = new AbortController();
    let resolveCompletion: ((value: unknown) => void) | undefined;
    const requestAgent = vi.fn((method: string) => {
      if (method === 'api.chat.cancel') {
        return Promise.resolve({ cancelled: true });
      }
      if (method === 'api.chat.completion') {
        return new Promise((resolve) => {
          resolveCompletion = resolve;
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const runtime = new GatewayApiRuntime({
      requestAgent,
      subscribeApiStream: () => () => {},
    });

    const completionPromise = runtime.handleChatCompletion({
      ...createChatRequest(),
      signal: controller.signal,
    });
    controller.abort();
    resolveCompletion?.({
      ok: true,
      response: {
        content: 'done',
        channelId: 'api:principal-1:session-1',
        inputTokens: 3,
        outputTokens: 2,
      },
    });

    await completionPromise;

    expect(requestAgent).toHaveBeenCalledWith(
      'api.chat.cancel',
      expect.objectContaining({ requestId: expect.any(String) }),
      95_000,
    );
  });

  it('fails closed when the gateway readiness provider is absent', () => {
    const requestAgent = vi.fn();
    const runtime = new GatewayApiRuntime({
      requestAgent,
      requestCompanionAgent: vi.fn(),
      subscribeApiStream: () => () => {},
    });
    expect(runtime.isReady()).toBe(false);
    expect(requestAgent).not.toHaveBeenCalled();
  });

  it('degrades health instead of throwing when no agent is connected yet', async () => {
    const runtime = new GatewayApiRuntime({
      requestAgent: vi.fn(async () => {
        throw new Error('No agent connected');
      }),
      subscribeApiStream: vi.fn(() => () => {}),
    });

    const health = await runtime.handleHealth();

    expect(health.status).toBe('degraded');
    expect(health.subsystems.memory.status).toBe('degraded');
    expect(health.continuity.status).toBe('degraded');
    expect(health.continuity.checks.gatewayLink.status).toBe('degraded');
    expect(health.continuity.checks.gatewayLink.detail).toContain('No agent connected');
    expect(health.continuity.checks.gatewayLink.meta).toEqual({ agentConnected: false });
  });

  it('passes an explicit chat completion timeout to the gateway request', async () => {
    const requestAgent = vi.fn(async () => ({
      ok: true,
      response: {
        content: 'ok',
        channelId: 'api:test',
        inputTokens: 1,
        outputTokens: 1,
      },
    }));
    const runtime = new GatewayApiRuntime({
      requestAgent,
      subscribeApiStream: vi.fn(() => () => {}),
    }, {
      chatRequestTimeoutMs: 123_456,
    });

    await runtime.handleChatCompletion({
      request: {
        model: 'openrouter/moonshotai/kimi-k2.5',
        messages: [{ role: 'user', content: 'hello' }],
      },
      principal: { id: 'principal-1', mode: 'api_key' },
      headers: {},
    });

    expect(requestAgent).toHaveBeenCalledWith(
      'api.chat.completion',
      expect.objectContaining({
        request: expect.objectContaining({
          model: 'openrouter/moonshotai/kimi-k2.5',
        }),
        timeoutMs: 117_456,
      }),
      123_456,
    );
  });

  it('adds a small buffer to the API request timeout when computing the gateway timeout', () => {
    expect(computeGatewayChatRequestTimeoutMs(120_000)).toBe(125_000);
    expect(computeGatewayChatRequestTimeoutMs(undefined)).toBe(95_000);
  });
});
