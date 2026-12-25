import {
  hasExactKeys,
  isBoundedString as boundedString,
  isObjectRecord as isRecord,
} from '../../../../src/shared/utils/types.js';
import { parseEmbodimentAction } from '../../../../src/shared/contracts/embodiment-action.js';
import { ACAC_AXES } from '../../../../src/shared/contracts/emotion-contracts.js';
import { COMPANION_TOOL_ACTIVITY_PHASES } from '../../../../src/shared/contracts/companion-relay.js';
import { TOOL_CALL_OUTCOMES } from '../../../../src/shared/contracts/tool-call-outcome.js';
import type { HubToClientMessage } from './events.js';

/** An event of unknown type or shape is refused, never passed on (charter §8.5, §12.6). */
export class HubFramingError extends Error {
  public override readonly name = 'HubFramingError';
  constructor(
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
  }
}

const HUB_TO_CLIENT_TYPES: ReadonlySet<HubToClientMessage['type']> = new Set([
  'session.ready',
  'hello.ack',
  'status',
  'text',
  'audio',
  'message',
  'action',
  'error-event',
  'relay.stt.result',
  'relay.tts.chunk',
  'relay.tts.done',
  'relay.error',
  'pong',
  'assistant.interrupted',
  'approval.requested',
  'approval.resolved',
  'artifact.created',
  'artifact.preview.result',
  'artifact.preview.error',
  'tool.activity',
  'emotion.snapshot',
  'embodiment.action',
  'device.location.status',
]);

function readType(payload: unknown): unknown {
  if (!isRecord(payload)) {
    return undefined;
  }
  return payload['type'];
}

function exactRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  return isRecord(value) && hasExactKeys(value, required, optional) ? value : null;
}

function optionalBoundedString(value: unknown, maximum = 65_536): boolean {
  return value === undefined || boundedString(value, maximum);
}

function oneOf(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === 'string' && allowed.includes(value);
}

function nonNegativeInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function isoTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)
    && !Number.isNaN(Date.parse(value));
}

function signedUnit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= -1 && value <= 1;
}

function unitInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function emotionVector(value: unknown): boolean {
  const record = exactRecord(value, ['valence', 'arousal', 'dominance']);
  return record !== null
    && signedUnit(record.valence) && signedUnit(record.arousal) && signedUnit(record.dominance);
}

/** Bounded, open-vocabulary discrete list: `[{ label, score }]`, ≤32 entries. */
function emotionDiscrete(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 32 && value.every((entry) => {
    const record = exactRecord(entry, ['label', 'score']);
    return record !== null && boundedString(record.label, 64) && unitInterval(record.score);
  });
}

/** ACAC axis scores: `[{ axis, score }]`, ≤ACAC_AXES.length, axes unique + known. */
function emotionAcacAxes(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > ACAC_AXES.length) return false;
  const axes: string[] = [];
  for (const entry of value) {
    const record = exactRecord(entry, ['axis', 'score']);
    if (!record || !oneOf(record.axis, ACAC_AXES) || !unitInterval(record.score)) return false;
    axes.push(record.axis as string);
  }
  return new Set(axes).size === axes.length;
}

function base64(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1_048_576
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value);
}

const CAPABILITIES = Object.freeze({
  input: ['text', 'microphone_pcm', 'final_transcript', 'vision_upload', 'wake_event', 'device_location'],
  output: [
    'text', 'subtitle', 'streamed_audio', 'local_file_audio', 'animation', 'action',
    'expression', 'gaze', 'servo', 'artifact', 'tool_activity', 'emotion',
  ],
  control: ['interrupt', 'mute', 'sleep_wake', 'presence', 'session_attach', 'approvals', 'touch'],
  safety: ['action_allowlist', 'confirmation_required', 'local_only'],
});

function capabilities(value: unknown): boolean {
  const record = exactRecord(value, [], ['input', 'output', 'control', 'safety']);
  if (!record) return false;
  return (Object.keys(CAPABILITIES) as Array<keyof typeof CAPABILITIES>).every((key) => {
    const entries = record[key];
    return entries === undefined || (Array.isArray(entries) && entries.length <= 32
      && new Set(entries).size === entries.length
      && entries.every(entry => oneOf(entry, CAPABILITIES[key])));
  });
}

function eventCapabilities(value: unknown): boolean {
  return Array.isArray(value)
    && value.length <= 1
    && new Set(value).size === value.length
    && value.every(entry => entry === 'approvals.v2');
}

function participant(value: unknown, user = false): boolean {
  const record = exactRecord(value, [], user ? ['id', 'name', 'canonicalContactId'] : ['id', 'name']);
  return record !== null
    && optionalBoundedString(record.id, 256)
    && optionalBoundedString(record.name, 256)
    && (!user || optionalBoundedString(record.canonicalContactId, 256));
}

function identity(value: unknown): boolean {
  if (value === undefined) return true;
  const record = exactRecord(value, ['source'], ['companion', 'user']);
  return record !== null
    && oneOf(record.source, ['framework', 'configured'])
    && (record.companion === undefined || participant(record.companion))
    && (record.user === undefined || participant(record.user, true));
}

function place(value: unknown): boolean {
  if (value === undefined) return true;
  const record = exactRecord(value, ['id', 'name']);
  return record !== null && boundedString(record.id, 256) && boundedString(record.name, 256);
}

function dataRecord(payload: unknown, required: readonly string[], optional: readonly string[] = []) {
  const outer = exactRecord(payload, ['type', 'data']);
  return outer ? exactRecord(outer.data, required, optional) : null;
}

/**
 * Like {@link dataRecord} but does NOT reject unknown `data` keys. Used ONLY for
 * `approval.requested` (approvals.v2): a newer server may add forward-compatible
 * fields, and the client must keep parsing the frame (known fields validated,
 * unknown keys tolerated) rather than drop the whole message. Unknown keys are
 * dropped downstream — the reducer only lifts the known fields into app state.
 */
function tolerantDataRecord(payload: unknown, required: readonly string[]): Record<string, unknown> | null {
  const outer = exactRecord(payload, ['type', 'data']);
  if (!outer || !isRecord(outer.data)) return null;
  const data = outer.data;
  return required.every(key => Object.hasOwn(data, key)) ? data : null;
}

/** v2 attribution: `{ parentLabel, parentId, shardLabel?, shardId? }`, ids opaque. */
function approvalAttribution(value: unknown): boolean {
  if (value === undefined) return true;
  const record = exactRecord(value, ['parentLabel', 'parentId'], ['shardLabel', 'shardId']);
  return record !== null
    && boundedString(record.parentLabel, 256) && boundedString(record.parentId, 256)
    && optionalBoundedString(record.shardLabel, 256) && optionalBoundedString(record.shardId, 256);
}

/** v2 grant mode: `{ kind: 'once' }` or `{ kind: 'ttl', ttlSeconds }`. */
function approvalGrantMode(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (value.kind === 'once') return exactRecord(value, ['kind']) !== null;
  if (value.kind === 'ttl') {
    const record = exactRecord(value, ['kind', 'ttlSeconds']);
    return record !== null && nonNegativeInteger(record.ttlSeconds, 31_536_000);
  }
  return false;
}

const STRICT_HUB_VALIDATORS: Record<HubToClientMessage['type'], (payload: unknown) => boolean> = {
  'session.ready': (payload) => {
    // `capabilities` is the hub's negotiated ceiling. It has been unconditional on the
    // wire since the hub advertised spoken-reply audio readiness (apps/satellite-hub/
    // src/ts/shared/protocol.ts `SessionReadyMessage`), but stays OPTIONAL here so
    // older hubs keep decoding. The hub is the wire authority; the closed-vocabulary
    // `capabilities` checker still applies, and unknown keys still fail closed.
    const record = exactRecord(payload, [
      'type', 'sessionId', 'channelId', 'deviceId', 'deviceName', 'satelliteId', 'audioFormat',
    ], ['identity', 'place', 'capabilities']);
    return record !== null
      && ['sessionId', 'channelId', 'deviceId', 'deviceName', 'satelliteId', 'audioFormat']
        .every(key => boundedString(record[key], 256))
      && (record.capabilities === undefined || capabilities(record.capabilities))
      && identity(record.identity) && place(record.place);
  },
  'hello.ack': (payload) => {
    const record = exactRecord(payload, [
      'type', 'sessionId', 'channelId', 'deviceId', 'deviceName', 'satelliteId',
      'satelliteName', 'capabilities',
    ], ['identity', 'place', 'eventCapabilities']);
    return record !== null
      && ['sessionId', 'channelId', 'deviceId', 'deviceName', 'satelliteId', 'satelliteName']
        .every(key => boundedString(record[key], 256))
      && capabilities(record.capabilities)
      && (record.eventCapabilities === undefined || eventCapabilities(record.eventCapabilities))
      && identity(record.identity) && place(record.place);
  },
  status: payload => {
    const record = exactRecord(payload, ['type', 'data']);
    return record !== null && boundedString(record.data, 256);
  },
  text: payload => {
    const record = exactRecord(payload, ['type', 'data']);
    return record !== null && boundedString(record.data);
  },
  audio: payload => {
    const record = exactRecord(payload, ['type', 'data']);
    return record !== null && base64(record.data);
  },
  message: payload => {
    const data = dataRecord(payload, ['role', 'content'], ['live', 'final']);
    return data !== null && oneOf(data.role, ['user', 'assistant'])
      // Live words are taken back with none when they turned out not to be any.
      && boundedString(data.content, undefined, data.role === 'user' && data.live === true && data.final !== true ? 0 : 1)
      && (data.live === undefined || typeof data.live === 'boolean')
      && (data.final === undefined || typeof data.final === 'boolean');
  },
  action: payload => {
    const record = exactRecord(payload, ['type', 'data']);
    return record !== null && oneOf(record.data, ['interrupt', 'pause-audio', 'play-audio']);
  },
  'error-event': payload => {
    const data = dataRecord(payload, ['message'], ['scope']);
    return data !== null && boundedString(data.message, 1024)
      && (!Object.hasOwn(data, 'scope') || data.scope === 'speech');
  },
  'relay.stt.result': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'text', 'provider'], ['latencyMs']);
    return record !== null && boundedString(record.requestId, 256) && boundedString(record.text)
      && boundedString(record.provider, 256)
      && (record.latencyMs === undefined || nonNegativeInteger(record.latencyMs, 3_600_000));
  },
  'relay.tts.chunk': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'audio']);
    return record !== null && boundedString(record.requestId, 256) && base64(record.audio);
  },
  'relay.tts.done': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'mimeType']);
    return record !== null && boundedString(record.requestId, 256) && boundedString(record.mimeType, 256);
  },
  'relay.error': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'operation', 'message']);
    return record !== null && boundedString(record.requestId, 256)
      && oneOf(record.operation, ['stt', 'tts']) && boundedString(record.message, 1024);
  },
  pong: payload => {
    const record = exactRecord(payload, ['type', 'sentAt']);
    return record !== null && nonNegativeInteger(record.sentAt);
  },
  'assistant.interrupted': payload => {
    const record = exactRecord(payload, ['type', 'sessionId']);
    return record !== null && boundedString(record.sessionId, 256);
  },
  'approval.requested': payload => {
    // Tolerate unknown future keys (approvals.v2 forward-compat); validate the
    // v1 required fields plus any known optional v1/v2 fields that are present.
    const data = tolerantDataRecord(payload, [
      'id', 'title', 'requestedAt', 'redactedContext', 'status',
    ]);
    return data !== null && boundedString(data.id, 256) && boundedString(data.title, 512)
      && isoTimestamp(data.requestedAt) && optionalBoundedString(data.expiresAt, 32)
      && (data.expiresAt === undefined || isoTimestamp(data.expiresAt))
      && boundedString(data.redactedContext, 4096) && data.status === 'pending'
      // v2 fields — validated when present, ignored when absent.
      && optionalBoundedString(data.sourceSystem, 64)
      && optionalBoundedString(data.action, 512)
      && optionalBoundedString(data.scope, 1024)
      && optionalBoundedString(data.reason, 4096)
      && approvalAttribution(data.attribution)
      && approvalGrantMode(data.grantMode);
  },
  'approval.resolved': payload => {
    const data = dataRecord(payload, ['id', 'status', 'resolvedAt']);
    return data !== null && boundedString(data.id, 256)
      && oneOf(data.status, ['approved', 'denied', 'expired', 'blocked'])
      && isoTimestamp(data.resolvedAt);
  },
  'artifact.created': payload => {
    const data = dataRecord(payload, [
      'id', 'label', 'mediaType', 'provenance', 'createdAt', 'previewable',
    ]);
    return data !== null && boundedString(data.id, 256) && boundedString(data.label, 512)
      && boundedString(data.mediaType, 256) && boundedString(data.provenance, 1024)
      && isoTimestamp(data.createdAt) && typeof data.previewable === 'boolean';
  },
  'artifact.preview.result': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'artifactId', 'mediaType', 'data']);
    return record !== null && boundedString(record.requestId, 256)
      && boundedString(record.artifactId, 256) && boundedString(record.mediaType, 256)
      && base64(record.data);
  },
  'artifact.preview.error': payload => {
    const record = exactRecord(payload, ['type', 'requestId', 'artifactId', 'message']);
    return record !== null && boundedString(record.requestId, 256)
      && boundedString(record.artifactId, 256) && boundedString(record.message, 1024);
  },
  'tool.activity': payload => {
    const data = dataRecord(payload, ['id', 'tool', 'phase', 'timestamp'], ['detail', 'outcome']);
    return data !== null && boundedString(data.id, 256) && boundedString(data.tool, 256)
      && oneOf(data.phase, COMPANION_TOOL_ACTIVITY_PHASES)
      && (data.outcome === undefined || oneOf(data.outcome, TOOL_CALL_OUTCOMES))
      && optionalBoundedString(data.detail, 4096) && isoTimestamp(data.timestamp);
  },
  'emotion.snapshot': payload => {
    const data = dataRecord(
      payload,
      ['trigger', 'vad', 'mood', 'discrete', 'confidence', 'timestamp'],
      ['acacAxes'],
    );
    return data !== null
      && oneOf(data.trigger, ['post_turn', 'vad_shift'])
      && emotionVector(data.vad) && emotionVector(data.mood)
      && emotionDiscrete(data.discrete) && unitInterval(data.confidence)
      && emotionAcacAxes(data.acacAxes) && isoTimestamp(data.timestamp);
  },
  'embodiment.action': payload => {
    const record = exactRecord(payload, ['type', 'data']);
    if (!record) return false;
    try { parseEmbodimentAction(record.data); return true; } catch { return false; }
  },
  'device.location.status': payload => {
    if (!isRecord(payload) || payload.type !== 'device.location.status') return false;
    if (payload.status === 'rejected') {
      const record = exactRecord(payload, ['type', 'status', 'reason']);
      return record !== null && oneOf(record.reason, [
        'unsupported_transport',
        'capability_unavailable',
        'configuration_unavailable',
        'invalid_sample',
        'transition_delivery_failed',
      ]);
    }
    const record = exactRecord(payload, ['type', 'status']);
    return record !== null && oneOf(record.status, ['located', 'unzoned', 'poor_accuracy']);
  },
};

/**
 * Parse one inbound WS text frame into a typed hub->client message.
 * Throws HubFramingError on malformed JSON or any unknown/missing `type`.
 * Never coerces unknown shapes into the union (fail closed).
 */
export function parseHubToClientMessage(raw: string): HubToClientMessage {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    throw new HubFramingError('Frame is not valid JSON', error);
  }
  const type = readType(payload);
  if (typeof type !== 'string' || !HUB_TO_CLIENT_TYPES.has(type as HubToClientMessage['type'])) {
    throw new HubFramingError(`Unknown hub->client message type: ${String(type)}`);
  }
  const validate = STRICT_HUB_VALIDATORS[type as HubToClientMessage['type']];
  if (validate && !validate(payload)) {
    throw new HubFramingError(`Malformed hub->client message body for type: ${type}`);
  }
  return payload as HubToClientMessage;
}
