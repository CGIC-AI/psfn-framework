import type { EventBus, ExternalTelemetryEvent } from '../event-bus.js';
import {
  satelliteAdmitsAuthenticatedOrigin,
  satelliteAdmitsAuthenticatedTelemetryScope,
  type SatelliteRegistryConfig,
  type SatelliteTelemetryScope,
} from '../contracts/satellite-registry.js';
import type { CompanionId } from '../routing/companion-id.js';
import { isRecord } from '../utils/types.js';

export interface SensorIngestReceipt {
  id: string;
  acceptedEventType: string;
  event: ExternalTelemetryEvent;
}

export interface SensorIngestPort {
  ingestTelemetry(event: ExternalTelemetryEvent): Promise<SensorIngestReceipt>;
}

export interface SharedSatelliteObservationDelivery {
  companionId: CompanionId;
  scope: SatelliteTelemetryScope;
  event: ExternalTelemetryEvent;
}

/** `type` uses the vocabulary satellite chat claims are refused with. */
export type SatelliteObservationResolution =
  | { ok: true; deliveries: SharedSatelliteObservationDelivery[] }
  | { ok: false; type: string; message: string };

function readNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Best-effort satellite identity of one telemetry event: an explicit payload id,
 * a nested origin/sensor id, else the declared source. Shared with the device
 * health tracker and the perception bridge so all key on exactly the same identity.
 */
export function resolveTelemetrySatelliteId(event: ExternalTelemetryEvent): string | undefined {
  const direct = readNonEmptyString(event.payload, ['satelliteId', 'satellite_id']);
  if (direct) return direct;
  for (const key of ['origin', 'satellite', 'site', 'sensor']) {
    const nested = event.payload[key];
    if (!isRecord(nested)) continue;
    const satelliteId = readNonEmptyString(nested, ['satelliteId', 'satellite_id', 'id']);
    if (satelliteId) return satelliteId;
  }
  return event.source.trim() || undefined;
}

function copyScalar(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      target[key] = value;
      return;
    }
  }
}

/** The lane a shared device's observations land in, whatever channel its sender names. */
export function sharedSatelliteObservationChannelId(satelliteId: string): string {
  return `satellite-observation:${satelliteId}`;
}

/**
 * Resolve exact recipients and strip a shared-device observation to the
 * minimum normalized fields cognition consumes. Raw payload keys, room
 * history never cross the companion routing boundary. Non-observation scopes
 * fall through to the generic companion delivery path (`null`). An observation
 * no companion may receive is refused with the reason: acknowledging it would
 * tell the sender that it took effect.
 */
export function resolveSharedSatelliteObservationDeliveries(input: {
  event: ExternalTelemetryEvent;
  registry: SatelliteRegistryConfig;
}): SatelliteObservationResolution | null {
  if (!input.registry.enabled) return null;
  const rawScope = input.event.scope?.trim();
  const scope: SatelliteTelemetryScope | undefined = rawScope === 'face'
    ? 'presence'
    : rawScope === 'presence' || rawScope === 'location'
      ? rawScope
      : undefined;
  if (!scope) return null;
  const satelliteId = resolveTelemetrySatelliteId(input.event);
  const satellite = input.registry.satellites.find(
    candidate => candidate.satelliteId === satelliteId,
  );
  if (!satellite) {
    return {
      ok: false,
      type: 'satellite_claim_not_registered',
      message: 'The observation names no registered satellite (payload.satelliteId, otherwise source)',
    };
  }
  const { auth } = input.event;
  if (!auth || !satelliteAdmitsAuthenticatedOrigin(satellite, auth)) {
    return {
      ok: false,
      type: 'satellite_principal_not_allowed',
      message: 'No endpoint of this satellite admits the authenticated principal and client certificate',
    };
  }
  if (!satelliteAdmitsAuthenticatedTelemetryScope(satellite, auth, scope)) {
    return {
      ok: false,
      type: 'satellite_capability_not_allowed',
      message: `No satellite endpoint that admits this principal grants the telemetry scope "${scope}"`,
    };
  }
  if (!satellite.sharedDevice) return null;
  const recipients = satellite.sharedDevice.observationRecipients
    .filter(recipient => recipient.scopes.includes(scope));
  if (recipients.length === 0) {
    return {
      ok: false,
      type: 'satellite_observation_no_recipient',
      message: `The shared-device policy of this satellite lets no companion receive the scope "${scope}"`,
    };
  }

  const payload: Record<string, unknown> = { satelliteId: satellite.satelliteId };
  if (satellite.placeId) payload.placeId = satellite.placeId;
  if (rawScope === 'face') {
    copyScalar(payload, input.event.payload, ['type', 'kind', 'event', 'eventType', 'action']);
    const rawClaim = input.event.payload.identityClaim
      ?? input.event.payload.identity_claim
      ?? input.event.payload.claim;
    if (isRecord(rawClaim)) {
      const claim: Record<string, unknown> = {};
      copyScalar(claim, rawClaim, ['hubIdentityId', 'hub_identity_id']);
      copyScalar(claim, rawClaim, ['confidence', 'score', 'probability']);
      payload.claim = claim;
    } else {
      const claim: Record<string, unknown> = {};
      copyScalar(claim, input.event.payload, ['hubIdentityId', 'hub_identity_id']);
      copyScalar(claim, input.event.payload, ['confidence', 'score', 'probability']);
      payload.claim = claim;
    }
  } else if (scope === 'presence') {
    copyScalar(payload, input.event.payload, ['action', 'state', 'status', 'presence']);
    copyScalar(payload, input.event.payload, ['present', 'detected', 'occupied']);
    copyScalar(payload, input.event.payload, ['confidence', 'score', 'probability']);
    copyScalar(payload, input.event.payload, ['occupancyCount', 'occupancy_count', 'count']);
  }

  const event: ExternalTelemetryEvent = {
    ...input.event,
    payload,
    channelId: sharedSatelliteObservationChannelId(satellite.satelliteId),
    scope: rawScope === 'face' ? 'face' : scope,
  };
  return {
    ok: true,
    deliveries: recipients.map(recipient => ({ companionId: recipient.companionId, scope, event })),
  };
}

export function createEventBusSensorIngestPort(
  eventBus: Pick<EventBus, 'emit'>,
): SensorIngestPort {
  return {
    async ingestTelemetry(event) {
      await eventBus.emit('external.telemetry.ingested', { event });
      return {
        id: event.id,
        acceptedEventType: event.eventType,
        event,
      };
    },
  };
}
