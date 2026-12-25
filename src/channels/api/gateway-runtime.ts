import type { ExternalTelemetryEvent } from '../../shared/event-bus.js';
import type { GatewayServer } from '../../boundary/gateway/server.js';
import type {
  ApiHealthResponse,
  ApiChatCompletionCancelRpcResult,
  ApiChatCompletionRpcResult,
  ApiCompanionUiShardActionRpcResult,
  ApiHealthRpcResult,
  ApiHealthSubsystemStatus,
  ApiRuntimeChatRequest,
  ApiCompanionUiKeyShardActionRpcParams,
  ApiCompanionUiShardAction,
  ApiServerRuntime,
  ApiTelemetryIngestRpcResult,
} from './types.js';
import type { TurnCallOffReason } from '../../shared/contracts/turn-call-off.js';
import { monotonicEpochNowMs } from '../../shared/telemetry/turn-performance.js';
import type { SatelliteRegistryProvider } from '../../shared/contracts/satellite-registry.js';
import { resolveSharedSatelliteObservationDeliveries } from '../../shared/telemetry/sensor-ingest-port.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  hasSatelliteClaimHeaders,
  resolveSatelliteClaim,
  type ResolvedSatelliteClaim,
} from '../backplane/satellite-registry.js';
import { createCompanionId, type CompanionId } from '../../shared/routing/companion-id.js';

const log = createComponentLogger('GatewayApiRuntime');

const DEFAULT_GATEWAY_CHAT_REQUEST_TIMEOUT_MS = 95_000;
const GATEWAY_CHAT_REQUEST_TIMEOUT_BUFFER_MS = 5_000;
const AGENT_CHAT_TURN_TIMEOUT_HEADROOM_MS = 1_000;

export interface GatewayApiRuntimeOptions {
  chatRequestTimeoutMs?: number;
  satelliteRegistryProvider?: SatelliteRegistryProvider;
  observationAudit?: (event: {
    satelliteId: string;
    companionId: string;
    scope: string;
    eventId: string;
    timestamp: number;
  }) => Promise<void>;
  now?: () => number;
}

export class GatewayApiRuntime implements ApiServerRuntime {
  private requestCounter = 0;
  private readonly chatRequestTimeoutMs: number;
  private readonly options: GatewayApiRuntimeOptions;

  constructor(
    private readonly gateway: Pick<
      GatewayServer,
      'requestAgent' | 'requestCompanionAgent' | 'subscribeApiStream' | 'holdAnswers'
    > & Partial<Pick<
      GatewayServer,
      'requestSharedSatelliteChatCompletion' | 'cancelSharedSatelliteChatCompletion' | 'isApiReady'
    >>,
    options: GatewayApiRuntimeOptions = {},
  ) {
    this.options = options;
    this.chatRequestTimeoutMs = normalizeGatewayChatRequestTimeoutMs(
      options.chatRequestTimeoutMs,
      DEFAULT_GATEWAY_CHAT_REQUEST_TIMEOUT_MS,
    );
  }

  isReady(): boolean {
    return this.gateway.isApiReady?.() === true;
  }

  async handleHealth(): Promise<ApiHealthRpcResult> {
    try {
      return await this.gateway.requestAgent<ApiHealthRpcResult>('api.health', {});
    } catch (error) {
      return buildGatewayDisconnectedHealth(error);
    }
  }

  async handleTelemetryIngest(event: ExternalTelemetryEvent): Promise<ApiTelemetryIngestRpcResult> {
    const result = await this.routeTelemetry(event);
    if (!result.ok) {
      // The sender is usually a device whose responses nobody reads.
      log.warn('Refused a telemetry event', {
        reason: result.error.type,
        source: event.source,
        principalId: event.auth?.principalId,
      });
    }
    return result;
  }

  private async routeTelemetry(event: ExternalTelemetryEvent): Promise<ApiTelemetryIngestRpcResult> {
    const registry = this.options.satelliteRegistryProvider?.();
    const observation = registry
      ? resolveSharedSatelliteObservationDeliveries({ event, registry })
      : null;
    if (observation && !observation.ok) {
      const { type, message } = observation;
      return { ok: false, error: { status: 403, type, message } };
    }
    if (observation) {
      const results = await Promise.all(observation.deliveries.map(async (delivery) => {
        const result = await this.gateway.requestCompanionAgent<ApiTelemetryIngestRpcResult>(
          delivery.companionId,
          'api.telemetry.ingest',
          { event: delivery.event },
        );
        if (result.ok) {
          await this.options.observationAudit?.({
            satelliteId: String(delivery.event.payload.satelliteId),
            companionId: delivery.companionId,
            scope: delivery.scope,
            eventId: delivery.event.id,
            timestamp: this.options.now?.() ?? Date.now(),
          });
        }
        return result;
      }));
      return results.find(result => !result.ok) ?? results[0]!;
    }
    return await this.gateway.requestAgent<ApiTelemetryIngestRpcResult>('api.telemetry.ingest', { event });
  }

  async handleChatCompletion(input: ApiRuntimeChatRequest): Promise<ApiChatCompletionRpcResult> {
    const receivedMonotonicAtMs = monotonicEpochNowMs();
    const receivedTimestampMs = Date.now();
    const requestId = `api-${Date.now()}-${++this.requestCounter}`;
    const unsubscribe = input.onDelta
      ? this.gateway.subscribeApiStream(requestId, input.onDelta, input.companionId)
      : () => {};

    let cancelled = false;
    const registry = this.options.satelliteRegistryProvider?.();
    const satelliteClaim = hasSatelliteClaimHeaders(input.headers)
      ? resolveSatelliteClaim({
          headers: input.headers,
          principal: input.principal,
          registry,
          ...(input.clientCert ? { clientCert: input.clientCert } : {}),
        })
      : undefined;
    if (satelliteClaim && !satelliteClaim.ok) {
      unsubscribe();
      return {
        ok: false,
        error: {
          status: satelliteClaim.status,
          type: satelliteClaim.type,
          message: satelliteClaim.message,
        },
      };
    }
    const activeSatelliteClaim = satelliteClaim?.ok ? satelliteClaim.value : undefined;
    const requestAgent = async <T>(
      method: string,
      params: unknown,
    ): Promise<T> => {
      const sharedSatellite = activeSatelliteClaim?.satellite.sharedDevice
        ? {
            ...activeSatelliteClaim.satellite,
            sharedDevice: activeSatelliteClaim.satellite.sharedDevice,
          }
        : undefined;
      if (sharedSatellite && method === 'api.chat.completion') {
        if (!activeSatelliteClaim) {
          throw new Error('Shared-satellite chat arbitration requires a valid satellite claim');
        }
        if (!this.gateway.requestSharedSatelliteChatCompletion) {
          throw new Error('Shared-satellite chat arbitration is not configured');
        }
        const explicitHumanInboundCompanionId = resolveHubDeviceCompanionAuthority(input)
          ?? resolveVirtualSpaceEmanationAuthority(input, activeSatelliteClaim);
        return await this.gateway.requestSharedSatelliteChatCompletion({
          satellite: sharedSatellite,
          canonicalContactId: activeSatelliteClaim.canonicalContactId,
          channelId: activeSatelliteClaim.channelId,
          ...(explicitHumanInboundCompanionId ? { explicitHumanInboundCompanionId } : {}),
          params: params as Parameters<
            GatewayServer['requestSharedSatelliteChatCompletion']
          >[0]['params'],
          timeoutMs: this.chatRequestTimeoutMs,
        }) as T;
      }
      if (sharedSatellite && method === 'api.chat.cancel') {
        if (!this.gateway.cancelSharedSatelliteChatCompletion) {
          return { cancelled: false } as T;
        }
        return await this.gateway.cancelSharedSatelliteChatCompletion(
          requestId,
          params,
          this.chatRequestTimeoutMs,
        ) as T;
      }
      if (!input.companionId) {
        return await this.gateway.requestAgent<T>(
          method,
          params,
          this.chatRequestTimeoutMs,
        );
      }
      return await this.gateway.requestCompanionAgent<T>(
        input.companionId,
        method,
        params,
        this.chatRequestTimeoutMs,
      );
    };
    const cancel = async (): Promise<ApiChatCompletionCancelRpcResult | undefined> => {
      if (cancelled) return undefined;
      cancelled = true;
      try {
        return await requestAgent<ApiChatCompletionCancelRpcResult>(
          'api.chat.cancel',
          {
            requestId,
            ...(input.signal?.reason === ('withdrawn' satisfies TurnCallOffReason) ? { withdrawn: true } : {}),
          },
        );
      } catch {
        return undefined;
      }
    };

    const onAbort = () => {
      void cancel();
    };

    if (input.signal) {
      if (input.signal.aborted) {
        unsubscribe();
        await cancel();
        return {
          ok: false,
          error: {
            status: 499,
            type: 'request_cancelled',
            message: 'Request cancelled',
          },
        };
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const letGo = input.mayFinish ? this.gateway.holdAnswers(requestId, input.mayFinish) : () => {};
    try {
      const result = await requestAgent<ApiChatCompletionRpcResult>('api.chat.completion', {
        requestId,
        request: input.request,
        principal: input.principal,
        headers: input.headers,
        ...(input.clientCert ? { clientCert: input.clientCert } : {}),
        ...(input.hubDevicePrincipal ? { hubDevicePrincipal: input.hubDevicePrincipal } : {}),
        ...(input.hubDeviceAttachment ? { hubDeviceAttachment: input.hubDeviceAttachment } : {}),
        ...(input.browserAttachment ? { browserAttachment: input.browserAttachment } : {}),
        ...(input.companionUiCapability ? { companionUiCapability: input.companionUiCapability } : {}),
        ...(input.companionUiPage ? { companionUiPage: input.companionUiPage } : {}),
        ...(input.fleetGardenContact ? { fleetGardenContact: input.fleetGardenContact } : {}),
        timeoutMs: computeAgentChatTurnTimeoutMs(this.chatRequestTimeoutMs),
        performance: { receivedMonotonicAtMs, receivedTimestampMs },
      });
      if (!result.ok || !input.companionId || result.response.companionId) {
        return result;
      }
      return {
        ...result,
        response: {
          ...result.response,
          companionId: input.companionId,
        },
      };
    } finally {
      if (input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
      letGo();
      unsubscribe();
    }
  }

  async handleCompanionUiShardAction(
    companionId: string,
    input: ApiCompanionUiShardAction,
  ): Promise<ApiCompanionUiShardActionRpcResult> {
    const requestId = `companion-ui-shard-${Date.now()}-${++this.requestCounter}`;
    return await this.gateway.requestCompanionAgent<ApiCompanionUiShardActionRpcResult>(
      companionId,
      'api.companion-ui.shard.action',
      { ...input, requestId },
      this.chatRequestTimeoutMs,
    );
  }

  async handleCompanionUiKeyShardAction(
    companionId: string,
    input: Omit<ApiCompanionUiKeyShardActionRpcParams, 'requestId'>,
  ): Promise<ApiCompanionUiShardActionRpcResult> {
    const requestId = `companion-ui-key-shard-${Date.now()}-${++this.requestCounter}`;
    return await this.gateway.requestCompanionAgent<ApiCompanionUiShardActionRpcResult>(
      companionId,
      'api.companion-ui.key-shard.action',
      { ...input, requestId },
      this.chatRequestTimeoutMs,
    );
  }
}

function resolveHubDeviceCompanionAuthority(
  input: ApiRuntimeChatRequest,
): CompanionId | undefined {
  if (!input.hubDevicePrincipal && !input.hubDeviceAttachment) return undefined;
  const companionId = input.companionId
    ? createCompanionId(input.companionId, 'Hub-device fleet companionId')
    : undefined;
  const principal = input.hubDevicePrincipal;
  const attachment = input.hubDeviceAttachment;
  if (!companionId || !principal || !attachment) {
    throw new Error('Authenticated Hub-device chat requires complete companion authority');
  }
  const attachmentActorCompanionId = attachment.actor.companionId;
  if (principal.companionId !== companionId
    || attachment.deviceActor.principal.companionId !== companionId
    || attachmentActorCompanionId !== companionId
    || attachment.channel.companionId !== companionId) {
    throw new Error('Authenticated Hub-device companion authority changed before arbitration');
  }
  return companionId;
}

/**
 * A turn signed by the Hub's world connector (a `virtual_space` projection,
 * psfn-framework-rqm6t) is inbound from a registered surface: the arbiter's
 * quiet-hours, rest and availability gates yield to it exactly as they do
 * for an attached human device. Speaker kind does not matter here — the
 * companion's own fatigue budget, not quiet hours, is what bounds AI chatter
 * in a shared world (operator rule 2026-09-10). The snapshot must name the
 * very claim this request resolved to, or it is ignored.
 */
function resolveVirtualSpaceEmanationAuthority(
  input: ApiRuntimeChatRequest,
  claim: ResolvedSatelliteClaim | undefined,
): CompanionId | undefined {
  const emanation = input.virtualSpaceEmanation;
  if (!emanation || !claim) return undefined;
  const companionId = input.companionId
    ? createCompanionId(input.companionId, 'Virtual-space emanation companionId')
    : undefined;
  if (!companionId) {
    throw new Error('Virtual-space emanation chat requires the gateway companion identity');
  }
  if (emanation.companionId !== companionId
    || emanation.satelliteId !== claim.satellite.satelliteId
    || emanation.endpointId !== claim.satellite.endpointId
    || emanation.sessionId !== claim.satellite.sessionId) {
    throw new Error('Virtual-space emanation snapshot does not match the resolved satellite claim');
  }
  return companionId;
}

function computeAgentChatTurnTimeoutMs(gatewayTimeoutMs: number): number {
  return Math.max(
    1,
    Math.floor(gatewayTimeoutMs) - GATEWAY_CHAT_REQUEST_TIMEOUT_BUFFER_MS - AGENT_CHAT_TURN_TIMEOUT_HEADROOM_MS,
  );
}

function buildGatewayDisconnectedHealth(error: unknown): ApiHealthResponse {
  const detail = error instanceof Error ? error.message : String(error);
  const checkedAt = new Date().toISOString();
  const pendingAgentStatus = buildPendingAgentStatus(detail);

  return {
    status: 'degraded',
    checkedAt,
    uptimeSeconds: Math.floor(process.uptime()),
    subsystems: {
      memory: pendingAgentStatus,
      llm: pendingAgentStatus,
      discord: pendingAgentStatus,
      embeddings: pendingAgentStatus,
      scheduler: pendingAgentStatus,
    },
    continuity: {
      status: 'degraded',
      checks: {
        database: pendingAgentStatus,
        gatewayLink: {
          status: 'degraded',
          detail,
          meta: {
            agentConnected: false,
          },
        },
        schedulerHealthcheck: pendingAgentStatus,
      },
    },
  };
}

function buildPendingAgentStatus(detail: string): ApiHealthSubsystemStatus {
  return {
    status: 'degraded',
    detail: `Waiting for agent health: ${detail}`,
    meta: {
      agentConnected: false,
    },
  };
}

function normalizeGatewayChatRequestTimeoutMs(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

export function computeGatewayChatRequestTimeoutMs(apiRequestTimeoutMs: number | undefined): number {
  if (typeof apiRequestTimeoutMs !== 'number' || !Number.isFinite(apiRequestTimeoutMs) || apiRequestTimeoutMs <= 0) {
    return DEFAULT_GATEWAY_CHAT_REQUEST_TIMEOUT_MS;
  }
  return Math.max(
    1,
    Math.floor(apiRequestTimeoutMs) + GATEWAY_CHAT_REQUEST_TIMEOUT_BUFFER_MS,
  );
}
