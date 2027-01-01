import { createHash } from 'node:crypto';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { hasExactKeys, isRecord, isRfc4122Uuid } from '../../shared/utils/types.js';
import type { SatelliteCapability, SatelliteTelemetryScope } from '../../shared/contracts/satellite-registry.js';
import type { FleetAuthAction } from '../../system/config/fleet-auth-config.js';
import type { CompiledGardenRequestTarget } from './request-capability-target.js';
import type { GardenRouteAuthorization } from './garden-route-authorization.js';
import { FLEET_AUTH_ACTION_BASE_ROLE } from './role-action-policy.js';
import { parseCompanionScreen, type CompanionScreen } from '../../shared/contracts/companion-screen.js';
import { parseCompanionViews, type CompanionView } from '../../shared/contracts/companion-sight.js';
import { COMPANION_UPLOAD_BYTES, COMPANION_UPLOAD_COUNT, type CompanionUpload } from '../../shared/contracts/companion-attachments.js';
import { parseCompanionUploads } from './companion-ui-attachments.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  COMPANION_EMBODIMENT_CAPABILITY,
  COMPANION_UI_CONTACT_UNLINKED_CAPABILITY,
  COMPANION_UI_DIALOGUE_CAPABILITY,
  COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES,
  COMPANION_UI_REPLY_DELTAS_CAPABILITY,
  COMPANION_UI_SPEECH_CAPABILITY,
  COMPANION_UI_THREAD_HISTORY_CAPABILITY,
  describeCompanionTouch,
  isCompanionTouch,
  COMPANION_TOUCH_LIMITS,
  type CompanionTouch,
  type CompanionTouches,
} from '../../shared/contracts/companion-relay.js';

export const COMPANION_UI_ACTION_RESOURCES = [
  'conversation.status',
  'conversation.history',
  'conversation.interact',
  'conversation.interrupt',
  'conversation.touch',
  'conversation.audio',
  'shards.list',
  'shards.history',
  'shards.interact',
  'shards.interrupt',
  'confirmations.list',
  'confirmations.resolve',
  'artifact.preview',
  'tool_activity.subscribe',
] as const;

export type CompanionUiActionResource = typeof COMPANION_UI_ACTION_RESOURCES[number];

export const COMPANION_UI_PROTOCOL_LIMITS = Object.freeze({
  maxFrameBytes: 1_048_576,
  maxTextCharacters: 65_536,
  maxArtifactIdCharacters: 200,
});

// Only inline media can use this space. Keep the ordinary envelope budget unchanged.
export const COMPANION_UI_MEDIA_FRAME_BYTES = COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes
  + 4 * (Math.ceil(COMPANION_UPLOAD_BYTES / 3) + COMPANION_UPLOAD_COUNT);

const RESOURCE_ACTION: Readonly<Record<CompanionUiActionResource, FleetAuthAction>> = Object.freeze({
  'conversation.status': 'companion.read',
  'conversation.history': 'companion.read',
  'conversation.interact': 'companion.interact',
  'conversation.interrupt': 'companion.interact',
  'conversation.touch': 'companion.interact',
  'conversation.audio': 'companion.interact',
  'shards.list': 'companion.read',
  'shards.history': 'companion.read',
  'shards.interact': 'companion.interact',
  'shards.interrupt': 'companion.interact',
  'confirmations.list': 'confirmations.read',
  'confirmations.resolve': 'confirmations.resolve',
  'artifact.preview': 'artifacts.read',
  'tool_activity.subscribe': 'tool_activity.read',
});

function physicalCeiling(
  capabilities: readonly SatelliteCapability[],
  telemetryScopes: readonly SatelliteTelemetryScope[],
): Readonly<{ capabilities: readonly SatelliteCapability[]; telemetryScopes: readonly SatelliteTelemetryScope[] }> {
  return Object.freeze({ capabilities: Object.freeze([...capabilities]), telemetryScopes: Object.freeze([...telemetryScopes]) });
}

const RESOURCE_PHYSICAL_CEILING: Readonly<Record<CompanionUiActionResource, Readonly<{
  capabilities: readonly SatelliteCapability[];
  telemetryScopes: readonly SatelliteTelemetryScope[];
}>>> = Object.freeze({
  'conversation.status': physicalCeiling([], ['status']),
  // Reading the text thread needs exactly the capability that wrote it.
  'conversation.history': physicalCeiling(['text'], []),
  'conversation.interact': physicalCeiling(['text'], []),
  // Stopping a reply needs what starting one needed (psfn-framework-glipp). It
  // grants nothing new: a socket can only end a turn it started itself, and it
  // learns nothing by doing so. Speech exists only behind `audio_output`, so a
  // session without that has none to stop.
  'conversation.interrupt': physicalCeiling(['text'], []),
  'conversation.touch': physicalCeiling(['touch'], []),
  'conversation.audio': physicalCeiling(['audio_input', 'speech_to_text'], []),
  'shards.list': physicalCeiling([], ['status']),
  'shards.history': physicalCeiling([], ['status']),
  'shards.interact': physicalCeiling(['text'], []),
  'shards.interrupt': physicalCeiling(['audio_output'], []),
  'confirmations.list': physicalCeiling([], ['approvals']),
  'confirmations.resolve': physicalCeiling([], ['approvals']),
  'artifact.preview': physicalCeiling([], ['artifacts']),
  'tool_activity.subscribe': physicalCeiling([], ['tool_activity']),
});

const FORBIDDEN_AUTHORITY_FIELDS = new Set([
  'assertion', 'audience', 'capability', 'channel', 'channelid', 'companion', 'companionid',
  'contact', 'contactid', 'device', 'deviceid', 'enrollment', 'enrollmentversion', 'human',
  'humanprincipal', 'identity', 'place', 'placeid', 'principal', 'principalid', 'provider',
  'requestcapability', 'session', 'sessionid', 'trusted', 'trustlevel', 'user',
]);
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const RESOURCE_SET = new Set<string>(COMPANION_UI_ACTION_RESOURCES);
const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export type CompanionUiActionBody =
  | Readonly<Record<string, never>>
  | Readonly<{ content: string; attachments?: readonly CompanionUpload[] }>
  | Readonly<{ interactionId: string }>
  | Readonly<CompanionTouches>
  | Readonly<{ transcript: string }>
  | Readonly<{ shardId: string }>
  | Readonly<{ shardId: string; content: string }>
  | Readonly<{ shardId: string; interactionId: string }>
  | Readonly<{ id: string; decision: 'approve' | 'deny' }>
  | Readonly<{ id: string }>
  | Readonly<{ subscribe: true }>;

export interface CompanionUiActionFrame {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly action: FleetAuthAction;
  readonly resource: CompanionUiActionResource;
  readonly body: CompanionUiActionBody;
}

export interface CompanionUiSessionConfigureFrame {
  readonly schemaVersion: 1;
  readonly type: 'session.configure';
  readonly eventCapabilities: readonly [typeof COMPANION_APPROVALS_V2_CAPABILITY];
  /** The browser opted into correlated reply `delta` frames before its terminal `result`. */
  readonly replyDeltas: boolean;
  /** The browser asked to read its main-thread history (granted only to a durable thread). */
  readonly threadHistory: boolean;
  /** The browser can draw her body and asked for `embodiment.action` events. */
  readonly embodiment: boolean;
  /** The page wants to hear her replies (granted only where the gateway can speak). */
  readonly speech: boolean;
  readonly dialogueOnly?: true;
  /** The page has words for a sign-in that is linked to no contact here. */
  readonly contactUnlinked: boolean;
  /** How the page shows her, if it says so. */
  readonly screen?: CompanionScreen;
}

export interface CompanionUiPhysicalCapabilityCeiling {
  readonly capabilities: readonly SatelliteCapability[];
  readonly telemetryScopes: readonly SatelliteTelemetryScope[];
}

/**
 * Physical ceiling of a session: an operator key or a signed-in browser. No
 * device stands behind it, so no device telemetry. The gateway hears and speaks
 * only where it has a provider for it; an agent, which cannot know that, allows
 * both. `avatar` tells a page that this gateway takes a description of its
 * screen: one that does not list it refuses the whole frame.
 */
export function companionUiDeviceFreeCeiling(
  audio: Readonly<{ hears: boolean; speaks: boolean }>,
): CompanionUiPhysicalCapabilityCeiling {
  return physicalCeiling(
    [
      'text', 'vision', 'image_upload', 'touch', 'avatar',
      ...(audio.hears ? ['audio_input', 'speech_to_text'] as const : []),
      ...(audio.speaks ? ['audio_output'] as const : []),
    ],
    ['status', 'approvals', 'artifacts', 'tool_activity', 'emotion'],
  );
}

export interface CompiledCompanionUiAction {
  readonly frame: CompanionUiActionFrame;
  readonly target: CompiledGardenRequestTarget;
  readonly physicalCeiling: Readonly<{
    capabilities: readonly SatelliteCapability[];
    telemetryScopes: readonly SatelliteTelemetryScope[];
  }>;
}

export class CompanionUiProtocolError extends Error {
  constructor(readonly code: 'invalid_frame' | 'authority_forbidden' | 'physical_capability_denied') {
    super('Companion UI action was denied');
    this.name = 'CompanionUiProtocolError';
  }
}

function deny(code: CompanionUiProtocolError['code'] = 'invalid_frame'): never {
  throw new CompanionUiProtocolError(code);
}

function rejectAuthorityFields(value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    if (!isRecord(current)) continue;
    for (const [key, child] of Object.entries(current)) {
      const normalized = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
      if (FORBIDDEN_AUTHORITY_FIELDS.has(normalized)) deny('authority_forbidden');
      pending.push(child);
    }
  }
}

function parseEmptyBody(value: unknown): Readonly<Record<string, never>> {
  if (!isRecord(value) || Object.keys(value).length !== 0) deny();
  return Object.freeze({});
}

function parseTouch(value: unknown): Readonly<CompanionTouch> {
  if (!isRecord(value) || !hasExactKeys(value, ['kind', 'region', 'count', 'durationMs']) || !isCompanionTouch(value)) deny();
  return Object.freeze({ kind: value.kind, region: value.region, count: value.count, durationMs: value.durationMs });
}

/** One touch, and with `next` those that followed it. */
function parseTouches(value: Record<string, unknown>): Readonly<CompanionTouches> {
  if (!Object.hasOwn(value, 'next')) return parseTouch(value);
  const { next, ...first } = value;
  if (!Array.isArray(next) || next.length === 0 || next.length >= COMPANION_TOUCH_LIMITS.inOneMessage) deny();
  return Object.freeze({ ...parseTouch(first), next: Object.freeze(next.map(parseTouch)) });
}

function parseBody(resource: CompanionUiActionResource, value: unknown): CompanionUiActionBody {
  if (!isRecord(value)) deny();
  switch (resource) {
    case 'conversation.status':
    case 'conversation.history':
    case 'shards.list':
    case 'confirmations.list':
      return parseEmptyBody(value);
    case 'conversation.interact': {
      if (!hasExactKeys(value, 'attachments' in value ? ['content', 'attachments'] : ['content']) || typeof value.content !== 'string'
        || value.content.length === 0 || value.content.length > COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters) deny();
      if (!('attachments' in value)) return Object.freeze({ content: value.content });
      const attachments = parseCompanionUploads(value.attachments);
      if (!attachments) deny();
      return Object.freeze({ content: value.content, attachments });
    }
    case 'shards.history':
      if (!hasExactKeys(value, ['shardId']) || typeof value.shardId !== 'string'
        || !REQUEST_ID_PATTERN.test(value.shardId)) deny();
      return Object.freeze({ shardId: value.shardId });
    case 'shards.interact':
      if (!hasExactKeys(value, ['shardId', 'content']) || typeof value.shardId !== 'string'
        || !REQUEST_ID_PATTERN.test(value.shardId) || typeof value.content !== 'string'
        || value.content.length === 0
        || value.content.length > COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters) deny();
      return Object.freeze({ shardId: value.shardId, content: value.content });
    case 'shards.interrupt':
      if (!hasExactKeys(value, ['shardId', 'interactionId']) || typeof value.shardId !== 'string'
        || !REQUEST_ID_PATTERN.test(value.shardId) || typeof value.interactionId !== 'string'
        || !REQUEST_ID_PATTERN.test(value.interactionId)) deny();
      return Object.freeze({ shardId: value.shardId, interactionId: value.interactionId });
    case 'conversation.interrupt':
      if (!hasExactKeys(value, ['interactionId']) || typeof value.interactionId !== 'string'
        || !REQUEST_ID_PATTERN.test(value.interactionId)) deny();
      return Object.freeze({ interactionId: value.interactionId });
    case 'conversation.touch':
      return parseTouches(value);
    case 'conversation.audio':
      if (!hasExactKeys(value, ['transcript']) || typeof value.transcript !== 'string'
        || value.transcript.length === 0 || value.transcript.length > COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters) deny();
      return Object.freeze({ transcript: value.transcript });
    case 'confirmations.resolve':
      if (!hasExactKeys(value, ['id', 'decision']) || typeof value.id !== 'string'
        || !ARTIFACT_ID_PATTERN.test(value.id)
        || (value.decision !== 'approve' && value.decision !== 'deny')) deny();
      return Object.freeze({ id: value.id, decision: value.decision });
    case 'artifact.preview':
      if (!hasExactKeys(value, ['id']) || typeof value.id !== 'string'
        || value.id.length > COMPANION_UI_PROTOCOL_LIMITS.maxArtifactIdCharacters
        || !ARTIFACT_ID_PATTERN.test(value.id)) deny();
      return Object.freeze({ id: value.id });
    case 'tool_activity.subscribe':
      if (!hasExactKeys(value, ['subscribe']) || value.subscribe !== true) deny();
      return Object.freeze({ subscribe: true as const });
  }
}

export function parseCompanionUiActionFrame(rawBody: Uint8Array): CompanionUiActionFrame {
  if (rawBody.byteLength === 0 || rawBody.byteLength > COMPANION_UI_MEDIA_FRAME_BYTES) deny();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).toString('utf8')) as unknown;
  } catch {
    return deny();
  }
  if (!isRecord(value) || !hasExactKeys(value, ['schemaVersion', 'requestId', 'action', 'resource', 'body'])
    || value.schemaVersion !== 1 || typeof value.requestId !== 'string'
    || !REQUEST_ID_PATTERN.test(value.requestId) || typeof value.resource !== 'string'
    || !RESOURCE_SET.has(value.resource)) deny();
  rejectAuthorityFields(value.body);
  const resource = value.resource as CompanionUiActionResource;
  const expectedAction = RESOURCE_ACTION[resource];
  if (value.action !== expectedAction) deny();
  const body = parseBody(resource, value.body);
  const mediaBytes = 'attachments' in body ? body.attachments?.reduce((sum, file) => sum + file.data.length, 0) ?? 0 : 0;
  if (rawBody.byteLength - mediaBytes > COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes) deny();
  return Object.freeze({
    schemaVersion: 1,
    requestId: value.requestId,
    action: expectedAction,
    resource,
    body,
  });
}

/**
 * First browser frame on the gateway-owned WebSocket. Event versions are
 * negotiated explicitly before the server sends session.ready or any event.
 * Undefined for any other frame.
 */
export function parseCompanionUiSessionConfigureFrame(
  rawBody: Uint8Array,
): CompanionUiSessionConfigureFrame | undefined {
  if (rawBody.byteLength === 0 || rawBody.byteLength > COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes) deny();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawBody).toString('utf8')) as unknown;
  } catch {
    return deny();
  }
  if (!isRecord(value) || value.type !== 'session.configure') return undefined;
  if (!hasExactKeys(value, ['schemaVersion', 'type', 'eventCapabilities'], ['screen'])
    || value.schemaVersion !== 1
    || !Array.isArray(value.eventCapabilities)) {
    deny();
  }
  // approvals.v2 is mandatory and first; optional capabilities follow once
  // each, in canonical order. Anything else is an unknown capability.
  const [approvals, ...optional] = value.eventCapabilities as unknown[];
  const order = optional.map(capability => COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES
    .indexOf(capability as typeof COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES[number]));
  if (approvals !== COMPANION_APPROVALS_V2_CAPABILITY
    || order.some((position, index) => position < 0 || (index > 0 && position <= order[index - 1]!))) {
    deny();
  }
  const dialogueOnly = optional.includes(COMPANION_UI_DIALOGUE_CAPABILITY);
  if (dialogueOnly && !optional.includes(COMPANION_UI_SPEECH_CAPABILITY)) deny();
  const embodiment = optional.includes(COMPANION_EMBODIMENT_CAPABILITY);
  return Object.freeze({
    schemaVersion: 1,
    type: 'session.configure',
    eventCapabilities: Object.freeze([COMPANION_APPROVALS_V2_CAPABILITY] as const),
    replyDeltas: optional.includes(COMPANION_UI_REPLY_DELTAS_CAPABILITY),
    threadHistory: optional.includes(COMPANION_UI_THREAD_HISTORY_CAPABILITY),
    embodiment,
    speech: optional.includes(COMPANION_UI_SPEECH_CAPABILITY),
    ...(dialogueOnly ? { dialogueOnly: true as const } : {}),
    contactUnlinked: optional.includes(COMPANION_UI_CONTACT_UNLINKED_CAPABILITY),
    ...(value.screen !== undefined ? { screen: embodiment ? describedScreen(value.screen) : deny() } : {}),
  });
}

function describedScreen(value: unknown): CompanionScreen {
  try {
    return parseCompanionScreen(value);
  } catch {
    return deny();
  }
}

/**
 * What the person lets their companion see, ahead of the message it belongs to.
 * Undefined for any other frame. A page sends one only to a gateway that lists
 * `avatar`: an older one refuses it.
 */
export function parseCompanionUiSightFrame(rawBody: Uint8Array): readonly CompanionView[] | undefined {
  if (rawBody.byteLength === 0 || rawBody.byteLength > COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes) deny();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawBody).toString('utf8')) as unknown;
  } catch {
    return deny();
  }
  if (!isRecord(value) || value.type !== 'session.sight') return undefined;
  if (!hasExactKeys(value, ['schemaVersion', 'type', 'views']) || value.schemaVersion !== 1) deny();
  try {
    return parseCompanionViews(value.views);
  } catch {
    return deny();
  }
}

function authorizationFor(resource: CompanionUiActionResource): GardenRouteAuthorization {
  const action = RESOURCE_ACTION[resource];
  const area = resource.startsWith('confirmations.') ? 'confirmations'
    : resource === 'artifact.preview' ? 'channel_artifacts'
      : resource === 'tool_activity.subscribe' ? 'telemetry'
        : 'companion';
  return Object.freeze({
    action,
    baseRole: FLEET_AUTH_ACTION_BASE_ROLE[action],
    resource: Object.freeze({ scope: 'garden_surface', area }),
    subjectRelation: 'current_companion',
    requirements: Object.freeze({
      assurance: 'oauth',
      confirmation: resource === 'confirmations.resolve' ? 'explicit' : 'none',
      approvals: Object.freeze([]),
    }),
    publicAccess: 'never',
    recoveryAccess: 'forbidden',
  });
}

function digest(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function companionUiActionRouteId(resource: CompanionUiActionResource): string {
  return `COMPANION_UI ${resource}`;
}

export function companionUiActionPath(companionId: string, resource: CompanionUiActionResource): string {
  return `/companion-ui/companions/${companionId}/ws/actions/${resource}`;
}

/** Exact prompt text for the prompt-bearing action resources. */
export function companionUiPromptContent(frame: CompanionUiActionFrame): string | undefined {
  const body = frame.body as Record<string, unknown>;
  if (frame.resource === 'conversation.interact') return String(body.content);
  if (frame.resource === 'shards.interact') return String(body.content);
  if (frame.resource === 'conversation.audio') return String(body.transcript);
  // The brackets tell what happened from what was said.
  if (frame.resource === 'conversation.touch') return `[${describeCompanionTouch(frame.body as CompanionTouches)}]`;
  return undefined;
}

export function companionUiShardSelector(frame: CompanionUiActionFrame): string | undefined {
  if (frame.resource !== 'shards.history'
    && frame.resource !== 'shards.interact'
    && frame.resource !== 'shards.interrupt') return undefined;
  return String((frame.body as Readonly<{ shardId: string }>).shardId);
}

export function resolveCompanionUiActionClassification(
  method: string,
  canonicalPath: string,
): { resource: CompanionUiActionResource; authorization: GardenRouteAuthorization; routeId: string } | undefined {
  if (method !== 'WS') return undefined;
  const match = /^\/companion-ui\/companions\/([0-9a-f-]+)\/ws\/actions\/([a-z_.]+)$/u.exec(canonicalPath);
  const companionIdMatch = match?.[1];
  const resourceMatch = match?.[2];
  if (!companionIdMatch || !resourceMatch || !isRfc4122Uuid(companionIdMatch) || !RESOURCE_SET.has(resourceMatch)) return undefined;
  const resource = resourceMatch as CompanionUiActionResource;
  return Object.freeze({ resource, authorization: authorizationFor(resource), routeId: companionUiActionRouteId(resource) });
}

export function compileCompanionUiAction(
  rawBody: Uint8Array,
  companionId: CompanionId,
  ceiling: CompanionUiPhysicalCapabilityCeiling,
): CompiledCompanionUiAction {
  const frame = parseCompanionUiActionFrame(rawBody);
  const required = RESOURCE_PHYSICAL_CEILING[frame.resource];
  if ('attachments' in frame.body && !ceiling.capabilities.includes('image_upload')) deny('physical_capability_denied');
  if (required.capabilities.some(capability => !ceiling.capabilities.includes(capability))
    || required.telemetryScopes.some(scope => !ceiling.telemetryScopes.includes(scope))) {
    deny('physical_capability_denied');
  }
  const authorization = authorizationFor(frame.resource);
  const bodyDigest = digest(rawBody);
  const canonicalPath = companionUiActionPath(companionId, frame.resource);
  const resource = Object.freeze({
    schemaVersion: 1 as const,
    kind: 'garden_route' as const,
    routeId: companionUiActionRouteId(frame.resource),
    scope: authorization.resource.scope,
    area: authorization.resource.area,
    companionId,
    pathParams: Object.freeze({ companionId, resource: frame.resource }),
    query: Object.freeze({}),
    bodyDigest,
  });
  const resourceDigest = digest(JSON.stringify(resource));
  const authorizationDigest = digest(JSON.stringify(authorization));
  const targetDigest = digest(JSON.stringify({
    schemaVersion: 1,
    method: 'WS',
    canonicalRequestTarget: canonicalPath,
    companionId,
    action: frame.action,
    authorizationDigest,
    resourceDigest,
  }));
  const target: CompiledGardenRequestTarget = Object.freeze({
    schemaVersion: 1,
    method: 'WS',
    canonicalPath,
    canonicalQuery: '',
    canonicalRequestTarget: canonicalPath,
    companionId,
    action: frame.action,
    authorization,
    resource,
    bodyDigest,
    bodyLength: rawBody.byteLength,
    resourceDigest,
    authorizationDigest,
    targetDigest,
    body: rawBody,
  });
  return Object.freeze({
    frame,
    target,
    physicalCeiling: Object.freeze({
      capabilities: Object.freeze([...ceiling.capabilities]),
      telemetryScopes: Object.freeze([...ceiling.telemetryScopes]),
    }),
  });
}
