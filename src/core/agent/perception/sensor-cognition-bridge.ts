// Sensor-to-cognition perception bridge.
//
// This module is intentionally a bridge only: it normalizes selected external
// telemetry into typed PerceptionEvent values and hands them to a
// PerceptionEventSink. Delivery into session notes, memory, contact resolution,
// proactive wakeups, or active-emanation handoff belongs to later workstreams.
// The explicit sink port below is the seam those follow-up beads plug into.

import type {
  EventBus,
  ExternalTelemetryEvent,
  PerceptionBridgeTelemetryCounter,
} from '../../../shared/event-bus.js';
import type {
  PlaceConfig,
  PlacesRegistryConfig,
} from '../../../shared/contracts/places-registry.js';
import type {
  SatelliteConfig,
  SatelliteRegistryConfig,
  SatelliteTelemetryAuthContext,
  SatelliteTelemetryScope,
} from '../../../shared/contracts/satellite-registry.js';
import { satelliteAdmitsAuthenticatedOrigin } from '../../../shared/contracts/satellite-registry.js';
import { createComponentLogger } from '../../../shared/logger.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import {
  resolveTelemetrySatelliteId,
  sharedSatelliteObservationChannelId,
} from '../../../shared/telemetry/sensor-ingest-port.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { isRecord } from '../../../shared/utils/types.js';

const log = createComponentLogger('SensorCognitionBridge');
const MAX_SEEN_EVENT_KEYS = 1_024;

// Sprint-10 04-M3: identity-claim payloads are screened with a fail-closed
// WHITELIST, not a denylist. The only content cognition consumes from a face
// identity claim is `hubIdentityId` + `confidence`; the rest of the payload is
// origin-routing/descriptor scaffolding the bridge itself reads. Any key that
// is not on this list — including raw-biometric fields like faceVector, iris,
// descriptors, or deeply nested blobs a denylist would miss — fails the claim
// closed before it can reach core cognition.
const IDENTITY_CLAIM_WHITELISTED_KEYS: ReadonlySet<string> = new Set([
  // Origin routing (resolveTelemetryOrigin reads these, incl. nested `origin`).
  'satelliteId', 'satellite_id',
  'placeId', 'place_id',
  'siteId', 'site_id',
  'affordanceId', 'affordance_id',
  'origin', 'satellite', 'site', 'sensor',
  'id',
  // Event descriptor (looksLikeIdentityClaim reads these).
  'type', 'kind', 'event', 'eventType', 'action',
  // Claim container.
  'identityClaim', 'identity_claim', 'claim',
  // Claim content — the ONLY fields consumed by cognition.
  'hubIdentityId', 'hub_identity_id',
  'confidence', 'score', 'probability',
]);
const IDENTITY_CLAIM_MAX_DEPTH = 4;

type PerceptionScope = 'presence' | 'face' | 'location';

interface ResolvedTelemetryOrigin {
  satellite: SatelliteConfig;
  place: PlaceConfig;
  satelliteId: string;
  placeId: string;
  siteId: string;
  channelId: string;
  affordanceId?: string;
}

interface PerceptionEventBase {
  eventId: string;
  rawEventType: string;
  source: string;
  occurredAt: string;
  receivedAt: string;
  scope: PerceptionScope;
  satelliteId: string;
  siteId: string;
  placeId: string;
  placeDisplayName: string;
  /** The conversation that is told; an event without one is refused. */
  channelId: string;
  affordanceId?: string;
}

export interface PresencePerceptionEvent extends PerceptionEventBase {
  kind: 'presence';
  action: 'detected' | 'cleared';
  confidence?: number;
  occupancyCount?: number;
}

export interface IdentityClaimPerceptionEvent extends PerceptionEventBase {
  kind: 'identity_claim';
  action: 'observed';
  hubIdentityId: string;
  confidence: number;
  claimSource: 'face';
}

export interface LocationPerceptionEvent extends PerceptionEventBase {
  kind: 'location';
  action: 'observed';
  scope: 'location';
}

export type PerceptionEvent =
  | PresencePerceptionEvent
  | IdentityClaimPerceptionEvent
  | LocationPerceptionEvent;

export interface PerceptionEventSink {
  handlePerceptionEvent(event: PerceptionEvent): void | Promise<void>;
}

export const NOOP_PERCEPTION_EVENT_SINK: PerceptionEventSink = Object.freeze({
  handlePerceptionEvent: () => undefined,
});

export function createNoopPerceptionEventSink(): PerceptionEventSink {
  return NOOP_PERCEPTION_EVENT_SINK;
}

export type PerceptionNormalizationFailureKind = 'ignored' | 'malformed' | 'unrecognized';

export interface PerceptionNormalizationFailure {
  ok: false;
  kind: PerceptionNormalizationFailureKind;
  reason: string;
  satelliteId?: string;
  placeId?: string;
}

export type PerceptionNormalizationResult =
  | { ok: true; event: PerceptionEvent }
  | PerceptionNormalizationFailure;

/** Whom the agent serves and what its owner files say; decides what an observation is worth. */
export interface PerceptionContext {
  satelliteRegistry?: SatelliteRegistryConfig;
  placesRegistry?: PlacesRegistryConfig;
  companionId?: CompanionId;
}

export interface SensorCognitionBridgeOptions extends PerceptionContext {
  eventBus: EventBus;
  sink?: PerceptionEventSink;
  logger?: Pick<typeof log, 'warn'>;
  now?: () => number;
}

export interface SensorCognitionBridge {
  readonly active: boolean;
  unsubscribe(): void;
  handleTelemetryEvent(event: ExternalTelemetryEvent): Promise<void>;
}

interface RegistryIndexes {
  satelliteById: Map<string, SatelliteConfig>;
  placeById: Map<string, PlaceConfig>;
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function readFiniteNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readBoolean(record: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function readRecord(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> | undefined {
  for (const key of keys) {
    const value = record[key];
    if (isRecord(value)) return value;
  }
  return undefined;
}

function normalizeScope(scope: string | undefined): PerceptionScope | undefined {
  const normalized = scope?.trim();
  return normalized === 'presence' || normalized === 'face' || normalized === 'location'
    ? normalized
    : undefined;
}

function buildRegistryIndexes(input: {
  satelliteRegistry?: SatelliteRegistryConfig;
  placesRegistry?: PlacesRegistryConfig;
}): RegistryIndexes {
  return {
    satelliteById: new Map((
      input.satelliteRegistry?.enabled ? input.satelliteRegistry.satellites : []
    ).map(satellite => [
      satellite.satelliteId,
      satellite,
    ])),
    placeById: new Map((input.placesRegistry?.places ?? []).map(place => [
      place.placeId,
      place,
    ])),
  };
}

function hasActiveBridgeConfig(input: {
  satelliteRegistry?: SatelliteRegistryConfig;
  placesRegistry?: PlacesRegistryConfig;
}): boolean {
  if (input.satelliteRegistry?.enabled !== true) return false;
  if (!input.placesRegistry || input.placesRegistry.places.length === 0) return false;
  return input.satelliteRegistry.satellites.some((satellite) => {
    if (!satellite.placeId) return false;
    return input.placesRegistry?.places.some(place => place.placeId === satellite.placeId) === true;
  });
}

// Fail-closed whitelist: returns true only when EVERY key in the identity-claim
// payload graph is expected scaffolding or claim content. Arrays and
// over-deep nesting are rejected (an identity claim is a flat set of scalar
// routing/claim fields), so raw biometric material — however it is named or
// nested — cannot pass.
function identityClaimPayloadIsWhitelisted(value: unknown, depth = 0): boolean {
  if (depth > IDENTITY_CLAIM_MAX_DEPTH) return false;
  if (Array.isArray(value)) return false;
  if (!isRecord(value)) return true;
  for (const [key, nested] of Object.entries(value)) {
    if (!IDENTITY_CLAIM_WHITELISTED_KEYS.has(key)) return false;
    if (!identityClaimPayloadIsWhitelisted(nested, depth + 1)) return false;
  }
  return true;
}

function readOriginRecord(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  return readRecord(payload, ['origin', 'satellite', 'site', 'sensor']);
}

/**
 * A sensor is heard where a chat turn with the same credential would land, so
 * its key opens no conversation it has no part in. The gateway gives a shared
 * device a lane of its own.
 */
function isConversationOfSatellite(
  satellite: SatelliteConfig,
  auth: SatelliteTelemetryAuthContext,
  channelId: string,
): boolean {
  if (satellite.sharedDevice) {
    return channelId === sharedSatelliteObservationChannelId(satellite.satelliteId);
  }
  return satellite.endpoints.some(endpoint => (
    endpoint.claimTypes.some(claimType => channelId.startsWith(`satellite:${claimType}:`))
    && satelliteAdmitsAuthenticatedOrigin({ ...satellite, endpoints: [endpoint] }, auth)
  ));
}

function resolveTelemetryOrigin(
  event: ExternalTelemetryEvent,
  scope: PerceptionScope,
  indexes: RegistryIndexes,
  companionId: CompanionId | undefined,
): ResolvedTelemetryOrigin | PerceptionNormalizationFailure {
  const payload = event.payload;
  const origin = readOriginRecord(payload);
  // The gateway checked the scope of exactly this satellite.
  const satelliteId = resolveTelemetrySatelliteId(event);
  const satellite = satelliteId ? indexes.satelliteById.get(satelliteId) : undefined;
  if (!satelliteId || !satellite) {
    return { ok: false, kind: 'malformed', reason: 'unregistered_satellite_origin', satelliteId };
  }

  // Sprint-10 04-M1: the payload-claimed satellite origin is only honored
  // when the credential that authenticated the ingest request is admitted by
  // that satellite's registered endpoint auth (principal binding, and cert
  // binding for mTLS endpoints). Telemetry without an authenticated origin
  // context fails closed.
  if (!event.auth) {
    return { ok: false, kind: 'malformed', reason: 'missing_authenticated_origin', satelliteId };
  }
  if (!satelliteAdmitsAuthenticatedOrigin(satellite, event.auth)) {
    return { ok: false, kind: 'malformed', reason: 'satellite_origin_not_authorized_for_principal', satelliteId };
  }

  if (satellite.sharedDevice) {
    // A face claim is a presence observation here, never a grant of vision access.
    const observed: SatelliteTelemetryScope = scope === 'face' ? 'presence' : scope;
    const recipient = satellite.sharedDevice.observationRecipients
      .find(candidate => candidate.companionId === companionId);
    if (!recipient?.scopes.includes(observed)) {
      return { ok: false, kind: 'malformed', reason: 'companion_is_no_observation_recipient', satelliteId };
    }
  }

  if (!satellite.placeId) {
    return { ok: false, kind: 'malformed', reason: 'satellite_has_no_place_binding', satelliteId };
  }

  const place = indexes.placeById.get(satellite.placeId);
  if (!place) {
    return {
      ok: false,
      kind: 'malformed',
      reason: 'satellite_place_binding_unresolved',
      satelliteId,
      placeId: satellite.placeId,
    };
  }

  const claimedPlaceId = readString(payload, ['placeId', 'place_id'])
    ?? (origin ? readString(origin, ['placeId', 'place_id']) : undefined);
  if (claimedPlaceId && claimedPlaceId !== satellite.placeId) {
    return {
      ok: false,
      kind: 'malformed',
      reason: 'claimed_place_does_not_match_satellite_binding',
      satelliteId,
      placeId: claimedPlaceId,
    };
  }

  const claimedSiteId = readString(payload, ['siteId', 'site_id'])
    ?? (origin ? readString(origin, ['siteId', 'site_id']) : undefined);
  if (claimedSiteId && claimedSiteId !== place.siteId) {
    return {
      ok: false,
      kind: 'malformed',
      reason: 'claimed_site_does_not_match_bound_place',
      satelliteId,
      placeId: place.placeId,
    };
  }

  const { channelId } = event;
  if (!channelId || !isConversationOfSatellite(satellite, event.auth, channelId)) {
    return {
      ok: false,
      kind: 'malformed',
      reason: channelId ? 'observation_names_foreign_conversation' : 'observation_names_no_conversation',
      satelliteId,
      placeId: place.placeId,
    };
  }

  return {
    satellite,
    place,
    satelliteId,
    placeId: place.placeId,
    siteId: place.siteId,
    channelId,
    affordanceId: readString(payload, ['affordanceId', 'affordance_id'])
      ?? (origin ? readString(origin, ['affordanceId', 'affordance_id']) : undefined),
  };
}

function normalizePresenceAction(event: ExternalTelemetryEvent): 'detected' | 'cleared' | undefined {
  const payload = event.payload;
  const present = readBoolean(payload, ['present', 'detected', 'occupied']);
  if (present === true) return 'detected';
  if (present === false) return 'cleared';

  const tokens = [
    readString(payload, ['action', 'state', 'status', 'presence']),
    readString(payload, ['event', 'eventType', 'type', 'kind']),
    event.eventType,
  ].filter((token): token is string => Boolean(token));

  for (const token of tokens) {
    const normalized = token.trim().toLowerCase().replaceAll('_', '-');
    if ([
      'detected',
      'entered',
      'occupied',
      'present',
      'presence-detected',
      'presence.detected',
      'external.telemetry.presence-detected',
    ].includes(normalized)) {
      return 'detected';
    }
    if ([
      'absent',
      'cleared',
      'exited',
      'not-present',
      'unoccupied',
      'presence-cleared',
      'presence.cleared',
      'external.telemetry.presence-cleared',
    ].includes(normalized)) {
      return 'cleared';
    }
  }
  return undefined;
}

function normalizePresenceEvent(
  event: ExternalTelemetryEvent,
  scope: PerceptionScope,
  origin: ResolvedTelemetryOrigin,
): PerceptionNormalizationResult {
  const action = normalizePresenceAction(event);
  if (!action) {
    return {
      ok: false,
      kind: 'unrecognized',
      reason: 'unrecognized_presence_event_shape',
      satelliteId: origin.satelliteId,
      placeId: origin.placeId,
    };
  }

  const confidence = readFiniteNumber(event.payload, ['confidence', 'score', 'probability']);
  const occupancyCount = readFiniteNumber(event.payload, ['occupancyCount', 'occupancy_count', 'count']);
  return {
    ok: true,
    event: {
      kind: 'presence',
      action,
      eventId: event.id,
      rawEventType: event.eventType,
      source: event.source,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      scope,
      satelliteId: origin.satelliteId,
      siteId: origin.siteId,
      placeId: origin.placeId,
      placeDisplayName: origin.place.displayName,
      channelId: origin.channelId,
      ...(origin.affordanceId ? { affordanceId: origin.affordanceId } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(occupancyCount !== undefined ? { occupancyCount } : {}),
    },
  };
}

function normalizeLocationEvent(
  event: ExternalTelemetryEvent,
  origin: ResolvedTelemetryOrigin,
): PerceptionNormalizationResult {
  return {
    ok: true,
    event: {
      kind: 'location',
      action: 'observed',
      eventId: event.id,
      rawEventType: event.eventType,
      source: event.source,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      scope: 'location',
      satelliteId: origin.satelliteId,
      siteId: origin.siteId,
      placeId: origin.placeId,
      placeDisplayName: origin.place.displayName,
      channelId: origin.channelId,
    },
  };
}

function normalizeIdentityClaimShape(
  payload: Record<string, unknown>,
): { hubIdentityId: string; confidence: number } | undefined {
  const claim = readRecord(payload, ['identityClaim', 'identity_claim', 'claim']) ?? payload;
  const hubIdentityId = readString(claim, ['hubIdentityId', 'hub_identity_id']);
  const confidence = readFiniteNumber(claim, ['confidence', 'score', 'probability']);
  if (!hubIdentityId || confidence === undefined) return undefined;
  return { hubIdentityId, confidence };
}

function normalizeIdentityClaimEvent(
  event: ExternalTelemetryEvent,
  scope: PerceptionScope,
  origin: ResolvedTelemetryOrigin,
): PerceptionNormalizationResult {
  if (scope !== 'face') {
    return {
      ok: false,
      kind: 'unrecognized',
      reason: 'identity_claim_requires_face_scope',
      satelliteId: origin.satelliteId,
      placeId: origin.placeId,
    };
  }
  if (!identityClaimPayloadIsWhitelisted(event.payload)) {
    return {
      ok: false,
      kind: 'malformed',
      reason: 'raw_biometric_payload_rejected',
      satelliteId: origin.satelliteId,
      placeId: origin.placeId,
    };
  }

  const claim = normalizeIdentityClaimShape(event.payload);
  if (!claim) {
    return {
      ok: false,
      kind: 'unrecognized',
      reason: 'unrecognized_identity_claim_event_shape',
      satelliteId: origin.satelliteId,
      placeId: origin.placeId,
    };
  }

  return {
    ok: true,
    event: {
      kind: 'identity_claim',
      action: 'observed',
      eventId: event.id,
      rawEventType: event.eventType,
      source: event.source,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      scope,
      satelliteId: origin.satelliteId,
      siteId: origin.siteId,
      placeId: origin.placeId,
      placeDisplayName: origin.place.displayName,
      channelId: origin.channelId,
      ...(origin.affordanceId ? { affordanceId: origin.affordanceId } : {}),
      hubIdentityId: claim.hubIdentityId,
      confidence: claim.confidence,
      claimSource: 'face',
    },
  };
}

function looksLikeIdentityClaim(event: ExternalTelemetryEvent): boolean {
  const payload = event.payload;
  if (readRecord(payload, ['identityClaim', 'identity_claim', 'claim'])) return true;
  if (readString(payload, ['hubIdentityId', 'hub_identity_id'])) return true;
  const token = readString(payload, ['type', 'kind', 'event', 'eventType', 'action']);
  if (!token) return false;
  const normalized = token.trim().toLowerCase().replaceAll('_', '-');
  return normalized === 'identity-claim'
    || normalized === 'identity-claim.observed'
    || normalized === 'face.identity-claim'
    || normalized === 'face.identity-claim.observed';
}

/**
 * The one place that decides whether the companion can be told about an event:
 * the bridge delivers by it, and `resolveObservationRefusal` answers the sender.
 */
export function normalizeExternalTelemetryToPerceptionEvent(
  input: PerceptionContext & { event: ExternalTelemetryEvent },
): PerceptionNormalizationResult {
  const { event } = input;
  const scope = normalizeScope(event.scope);
  if (!scope) {
    return { ok: false, kind: 'ignored', reason: 'scope_not_relevant_to_perception' };
  }
  if (!isRecord(event.payload)) {
    return { ok: false, kind: 'malformed', reason: 'payload_must_be_object' };
  }

  const indexes = buildRegistryIndexes(input);
  const origin = resolveTelemetryOrigin(event, scope, indexes, input.companionId);
  if ('ok' in origin) return origin;

  if (scope === 'presence') {
    return normalizePresenceEvent(event, scope, origin);
  }
  if (scope === 'location') {
    return normalizeLocationEvent(event, origin);
  }
  if (looksLikeIdentityClaim(event)) {
    return normalizeIdentityClaimEvent(event, scope, origin);
  }
  return {
    ok: false,
    kind: 'unrecognized',
    reason: 'unrecognized_face_event_shape',
    satelliteId: origin.satelliteId,
    placeId: origin.placeId,
  };
}

/** Only the bridge reads these. Every other type has a reader of its own, whatever scope it carries. */
const EVENT_TYPES_ONLY_PERCEPTION_READS: ReadonlySet<string> = new Set([
  'external.telemetry.status',
  'external.telemetry.incident',
]);

/** Why the agent would drop this event, or null when it has a use for it. */
export function resolveObservationRefusal(
  event: ExternalTelemetryEvent,
  context: PerceptionContext,
): string | null {
  if (!EVENT_TYPES_ONLY_PERCEPTION_READS.has(event.eventType)) return null;
  const result = normalizeExternalTelemetryToPerceptionEvent({ ...context, event });
  return result.ok || result.kind === 'ignored' ? null : result.reason;
}

function telemetryCounterForFailure(kind: PerceptionNormalizationFailureKind): PerceptionBridgeTelemetryCounter {
  if (kind === 'malformed') return 'malformed';
  if (kind === 'unrecognized') return 'unrecognized';
  return 'unrecognized';
}

class DefaultSensorCognitionBridge implements SensorCognitionBridge {
  readonly active = true;
  private readonly eventBus: EventBus;
  private readonly context: PerceptionContext;
  private readonly sink: PerceptionEventSink;
  private readonly logger: Pick<typeof log, 'warn'>;
  private readonly now: () => number;
  private readonly seenEventKeys: string[] = [];
  private readonly seenEventKeySet = new Set<string>();
  private readonly unsubscribeHandler: () => void;

  constructor(options: Required<Pick<SensorCognitionBridgeOptions, 'eventBus' | 'sink' | 'logger' | 'now'>>
    & { context: PerceptionContext }) {
    this.eventBus = options.eventBus;
    this.context = options.context;
    this.sink = options.sink;
    this.logger = options.logger;
    this.now = options.now;
    this.unsubscribeHandler = this.eventBus.on('external.telemetry.ingested', async ({ event }) => {
      await this.handleTelemetryEvent(event);
    });
  }

  unsubscribe(): void {
    this.unsubscribeHandler();
  }

  async handleTelemetryEvent(event: ExternalTelemetryEvent): Promise<void> {
    try {
      await this.handleTelemetryEventUnsafe(event);
    } catch (error) {
      this.logger.warn('Sensor cognition bridge subscriber failed', {
        error: toErrorMessage(error),
        eventId: event.id,
        rawEventType: event.eventType,
        source: event.source,
        scope: event.scope,
      });
      await this.emitTelemetry({
        counter: 'sink_error',
        reason: 'subscriber_exception',
        event,
      });
    }
  }

  private async handleTelemetryEventUnsafe(event: ExternalTelemetryEvent): Promise<void> {
    const result = normalizeExternalTelemetryToPerceptionEvent({ ...this.context, event });
    if (!result.ok) {
      if (result.kind === 'ignored') return;
      this.logger.warn('Sensor cognition bridge dropped telemetry event', {
        reason: result.reason,
        eventId: event.id,
        rawEventType: event.eventType,
        source: event.source,
        scope: event.scope,
        satelliteId: result.satelliteId,
        placeId: result.placeId,
      });
      await this.emitTelemetry({
        counter: telemetryCounterForFailure(result.kind),
        reason: result.reason,
        event,
        satelliteId: result.satelliteId,
        placeId: result.placeId,
      });
      return;
    }

    const seenKey = `${result.event.kind}:${result.event.eventId}`;
    if (this.hasSeen(seenKey)) {
      await this.emitTelemetry({
        counter: 'duplicate',
        reason: 'duplicate_perception_event',
        event,
        perception: result.event,
      });
      return;
    }
    this.markSeen(seenKey);

    try {
      await this.sink.handlePerceptionEvent(result.event);
    } catch (error) {
      this.logger.warn('Sensor cognition bridge sink failed', {
        error: toErrorMessage(error),
        eventId: event.id,
        rawEventType: event.eventType,
        source: event.source,
        scope: event.scope,
        satelliteId: result.event.satelliteId,
        placeId: result.event.placeId,
        perceptionKind: result.event.kind,
      });
      await this.emitTelemetry({
        counter: 'sink_error',
        reason: 'sink_failed',
        event,
        perception: result.event,
      });
      return;
    }

    await this.emitTelemetry({
      counter: 'delivered',
      reason: 'perception_event_delivered',
      event,
      perception: result.event,
    });
  }

  private hasSeen(key: string): boolean {
    return this.seenEventKeySet.has(key);
  }

  private markSeen(key: string): void {
    this.seenEventKeySet.add(key);
    this.seenEventKeys.push(key);
    if (this.seenEventKeys.length <= MAX_SEEN_EVENT_KEYS) return;
    const removed = this.seenEventKeys.shift();
    if (removed) this.seenEventKeySet.delete(removed);
  }

  private async emitTelemetry(input: {
    counter: PerceptionBridgeTelemetryCounter;
    reason: string;
    event: ExternalTelemetryEvent;
    perception?: PerceptionEvent;
    satelliteId?: string;
    placeId?: string;
  }): Promise<void> {
    try {
      const satelliteId = input.perception?.satelliteId ?? input.satelliteId;
      const placeId = input.perception?.placeId ?? input.placeId;
      await this.eventBus.emit('agent.perception.bridge.telemetry', {
        counter: input.counter,
        reason: input.reason,
        eventId: input.event.id,
        rawEventType: input.event.eventType,
        source: input.event.source,
        ...(input.event.scope ? { scope: input.event.scope } : {}),
        ...(input.event.channelId ? { channelId: input.event.channelId } : {}),
        ...(satelliteId ? { satelliteId } : {}),
        ...(placeId ? { placeId } : {}),
        ...(input.perception && input.perception.kind !== 'location'
          ? { perceptionKind: input.perception.kind }
          : {}),
        timestamp: this.now(),
      });
    } catch (error) {
      this.logger.warn('Sensor cognition bridge telemetry emit failed', {
        error: toErrorMessage(error),
        eventId: input.event.id,
        counter: input.counter,
      });
    }
  }
}

class InactiveSensorCognitionBridge implements SensorCognitionBridge {
  readonly active = false;

  unsubscribe(): void {
    // No-op: absent/off registry config is byte-identical to no bridge.
  }

  async handleTelemetryEvent(): Promise<void> {
    // No-op: absent/off registry config is byte-identical to no bridge.
  }
}

export function createSensorCognitionBridge(options: SensorCognitionBridgeOptions): SensorCognitionBridge {
  if (!hasActiveBridgeConfig(options)) {
    return new InactiveSensorCognitionBridge();
  }
  return new DefaultSensorCognitionBridge({
    eventBus: options.eventBus,
    context: options,
    sink: options.sink ?? NOOP_PERCEPTION_EVENT_SINK,
    logger: options.logger ?? log,
    now: options.now ?? Date.now,
  });
}
