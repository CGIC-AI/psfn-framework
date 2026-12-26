import {
  SATELLITE_CAPABILITIES as REGISTRY_CAPABILITIES,
  SATELLITE_TELEMETRY_SCOPES as REGISTRY_TELEMETRY_SCOPES,
} from '../../../../src/shared/contracts/satellite-registry.js';
import { isObjectRecord as isRecord } from '../../../../src/shared/utils/types.js';
import type {
  ApprovalResolvedStatus,
  SatelliteCapabilities,
  SatelliteInputCapability,
  SatelliteOutputCapability,
} from '../protocol/events.js';
import type { SatelliteHubSession } from './client.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES,
} from '../../../../src/shared/contracts/companion-relay.js';
import { parseHubToClientMessage } from '../protocol/framing.js';
import type { HubToClientMessage } from '../protocol/events.js';
import { hasExactKeys } from '../protocol/validation.js';
import type {
  ShardChatAttribution,
  ShardChatMessage,
  ShardChatResponse,
  ShardDirectoryEntry,
} from '../../../../src/shared/contracts/shard-directory.js';
import { parseCompanionId } from '../../../../src/shared/routing/companion-id.js';

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
// Mirrors the gateway's COMPANION_UI_PROTOCOL_LIMITS reply and frame ceilings.
const MAX_TEXT_CHARACTERS = 65_536;
const MAX_HISTORY_CHARACTERS = 1_048_576;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SATELLITE_CAPABILITIES = new Set<string>(REGISTRY_CAPABILITIES);
const TELEMETRY_SCOPES = new Set<string>(REGISTRY_TELEMETRY_SCOPES);

export type CompanionUiResource =
  | 'conversation.history'
  | 'conversation.interact'
  | 'conversation.interrupt'
  | 'conversation.touch'
  | 'shards.list'
  | 'shards.history'
  | 'shards.interact'
  | 'shards.interrupt'
  | 'confirmations.resolve'
  | 'artifact.preview';

export interface AttachmentReady {
  readonly device: Readonly<{ id: string; label: string }>;
  readonly place?: Readonly<{ id: string; label: string }>;
  readonly capabilities: readonly string[];
  readonly telemetryScopes: readonly string[];
  readonly eventCapabilities: readonly string[];
}

/**
 * `denied`: an authority/protocol refusal; `internal_error`: a server fault;
 * `cancelled`: an interrupted turn's terminal; `contact_unlinked`: the account
 * is linked to no contact here. The socket stays open for the last two.
 */
export type GatewayFailureCode = 'denied' | 'internal_error' | 'cancelled' | 'contact_unlinked';

const FAILURE_CODES: ReadonlySet<unknown> = new Set<GatewayFailureCode>([
  'denied', 'internal_error', 'cancelled', 'contact_unlinked',
]);

function isFailureCode(value: unknown): value is GatewayFailureCode {
  return FAILURE_CODES.has(value);
}

/** One correlated reply chunk; the terminal `result` carries the authoritative text. */
export interface GatewayReplyDelta {
  readonly requestId: string;
  readonly sequence: number;
  readonly text: string;
}

export interface GatewayThreadHistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAt: number;
  readonly pending?: true;
}

export interface GatewayResult {
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly failure?: GatewayFailureCode;
}

function boundedLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function parsePresentation(value: unknown): Readonly<{ id: string; label: string }> | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['id', 'label'])
    || typeof value.id !== 'string' || !ID.test(value.id) || !boundedLabel(value.label)) return undefined;
  return Object.freeze({ id: value.id, label: value.label });
}

function closedStringArray(value: unknown, allowed: ReadonlySet<string>): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > allowed.size
    || value.some(entry => typeof entry !== 'string' || !allowed.has(entry))
    || new Set(value).size !== value.length) return undefined;
  return Object.freeze([...value] as string[]);
}

export function validCompanionRequestId(value: string): boolean {
  return REQUEST_ID.test(value);
}

export function parseAttachmentReady(value: unknown): AttachmentReady | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.type !== 'session.ready'
    || !hasExactKeys(
      value,
      ['schemaVersion', 'type', 'device', 'capabilities', 'telemetryScopes', 'eventCapabilities'],
      ['place'],
    )) {
    return undefined;
  }
  const device = parsePresentation(value.device);
  const place = value.place === undefined ? undefined : parsePresentation(value.place);
  const capabilities = closedStringArray(value.capabilities, SATELLITE_CAPABILITIES);
  const telemetryScopes = closedStringArray(value.telemetryScopes, TELEMETRY_SCOPES);
  const eventCapabilities = closedStringArray(
    value.eventCapabilities,
    new Set([COMPANION_APPROVALS_V2_CAPABILITY, ...COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES]),
  );
  if (!device || (value.place !== undefined && !place)
    || !capabilities || !telemetryScopes || !eventCapabilities) return undefined;
  return Object.freeze({
    device,
    ...(place ? { place } : {}),
    capabilities,
    telemetryScopes,
    eventCapabilities,
  });
}

export function parseGatewayEvent(value: unknown): HubToClientMessage | undefined {
  if (!isRecord(value)
    || !hasExactKeys(value, ['schemaVersion', 'type', 'event'])
    || value.schemaVersion !== 1
    || value.type !== 'event') return undefined;
  try {
    const event = parseHubToClientMessage(JSON.stringify(value.event));
    if (event.type === 'approval.requested') {
      const data = event.data;
      if (data.sourceSystem === undefined || data.attribution === undefined
        || data.action === undefined || data.scope === undefined
        || data.reason === undefined || data.grantMode === undefined) return undefined;
    }
    return event;
  } catch {
    return undefined;
  }
}

export function parseGatewayResult(value: unknown): GatewayResult | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.type !== 'result' || typeof value.ok !== 'boolean') {
    return undefined;
  }
  if (value.ok) {
    if (!hasExactKeys(value, ['schemaVersion', 'type', 'requestId', 'ok', 'result'])
      || typeof value.requestId !== 'string' || !REQUEST_ID.test(value.requestId)) return undefined;
    return { requestId: value.requestId, ok: true, result: value.result };
  }
  if (!hasExactKeys(value, ['schemaVersion', 'type', 'requestId', 'ok', 'error'])
    || typeof value.requestId !== 'string'
    || (value.requestId !== '' && !REQUEST_ID.test(value.requestId))
    || !isRecord(value.error) || !hasExactKeys(value.error, ['code'])
    || !isFailureCode(value.error.code)) return undefined;
  return { requestId: value.requestId, ok: false, failure: value.error.code };
}

export function parseReplyDelta(value: unknown): GatewayReplyDelta | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.type !== 'delta'
    || !hasExactKeys(value, ['schemaVersion', 'type', 'requestId', 'sequence', 'text'])
    || typeof value.requestId !== 'string' || !REQUEST_ID.test(value.requestId)
    || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0
    || typeof value.text !== 'string' || value.text.length === 0
    || value.text.length > MAX_TEXT_CHARACTERS) return undefined;
  return { requestId: value.requestId, sequence: Number(value.sequence), text: value.text };
}

/** Bounded by size, not count: the server sizes the window from its own settings. */
export function parseThreadHistory(value: unknown): readonly GatewayThreadHistoryMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const messages: GatewayThreadHistoryMessage[] = [];
  let characters = 0;
  for (const item of value) {
    if (!isRecord(item) || !hasExactKeys(item, ['role', 'content', 'createdAt'], ['pending'])
      || (item.role !== 'user' && item.role !== 'assistant')
      || (item.pending !== undefined && (item.pending !== true || item.role !== 'user'))
      || typeof item.content !== 'string' || item.content.length === 0
      || item.content.length > MAX_TEXT_CHARACTERS
      || !Number.isSafeInteger(item.createdAt) || Number(item.createdAt) < 0) return undefined;
    characters += item.content.length;
    if (characters > MAX_HISTORY_CHARACTERS) return undefined;
    messages.push(Object.freeze({
      role: item.role,
      content: item.content,
      createdAt: Number(item.createdAt),
      ...(item.pending ? { pending: true as const } : {}),
    }));
  }
  return Object.freeze(messages);
}

export function parseAgentResponse(value: unknown): { content: string } | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['content', 'channelId', 'inputTokens', 'outputTokens'], ['noReply'])
    || typeof value.content !== 'string' || value.content.length > 65_536
    || typeof value.channelId !== 'string' || value.channelId.length === 0 || value.channelId.length > 256
    || !Number.isSafeInteger(value.inputTokens) || Number(value.inputTokens) < 0
    || !Number.isSafeInteger(value.outputTokens) || Number(value.outputTokens) < 0
    || (value.noReply !== undefined && !validNoReply(value.noReply))) return undefined;
  return { content: value.content };
}

export function parseShardDirectory(value: unknown): readonly ShardDirectoryEntry[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const entries: ShardDirectoryEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)
      || !hasExactKeys(item, ['shardId', 'label', 'purpose', 'availability', 'startedAt'])
      || typeof item.shardId !== 'string' || !REQUEST_ID.test(item.shardId)
      || !boundedLabel(item.label) || typeof item.purpose !== 'string' || item.purpose.length > 240
      || !['starting', 'available', 'degraded'].includes(String(item.availability))
      || !Number.isSafeInteger(item.startedAt) || Number(item.startedAt) < 0) return undefined;
    entries.push(Object.freeze({
      shardId: item.shardId,
      label: item.label,
      purpose: item.purpose,
      availability: item.availability as ShardDirectoryEntry['availability'],
      startedAt: Number(item.startedAt),
    }));
  }
  if (new Set(entries.map(entry => entry.shardId)).size !== entries.length) return undefined;
  return Object.freeze(entries);
}

function parseShardAttribution(
  value: unknown,
  expectedShardId: string,
): ShardChatAttribution | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['parentCompanionId', 'shardId'])
    || value.shardId !== expectedShardId) return undefined;
  const parentCompanionId = parseCompanionId(value.parentCompanionId);
  if (!parentCompanionId) return undefined;
  return Object.freeze({
    parentCompanionId,
    shardId: value.shardId,
  });
}

export function parseShardHistory(
  value: unknown,
  expectedShardId: string,
): readonly ShardChatMessage[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const messages: ShardChatMessage[] = [];
  for (const item of value) {
    if (!isRecord(item)
      || !hasExactKeys(item, ['id', 'role', 'content', 'createdAt', 'attribution'])
      || typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 256
      || (item.role !== 'user' && item.role !== 'assistant')
      || typeof item.content !== 'string' || item.content.length > 65_536
      || !Number.isSafeInteger(item.createdAt) || Number(item.createdAt) < 0) return undefined;
    const attribution = parseShardAttribution(item.attribution, expectedShardId);
    if (!attribution) return undefined;
    messages.push(Object.freeze({
      id: item.id,
      role: item.role,
      content: item.content,
      createdAt: Number(item.createdAt),
      attribution,
    }));
  }
  return Object.freeze(messages);
}

export function parseShardAgentResponse(
  value: unknown,
  expectedShardId: string,
): ShardChatResponse | undefined {
  if (!isRecord(value)
    || !hasExactKeys(value, ['content', 'channelId', 'inputTokens', 'outputTokens', 'attribution'])
    || typeof value.content !== 'string' || value.content.length > 65_536
    || typeof value.channelId !== 'string' || value.channelId.length === 0 || value.channelId.length > 256
    || !Number.isSafeInteger(value.inputTokens) || Number(value.inputTokens) < 0
    || !Number.isSafeInteger(value.outputTokens) || Number(value.outputTokens) < 0) return undefined;
  const attribution = parseShardAttribution(value.attribution, expectedShardId);
  if (!attribution) return undefined;
  return Object.freeze({
    content: value.content,
    channelId: value.channelId,
    inputTokens: Number(value.inputTokens),
    outputTokens: Number(value.outputTokens),
    attribution,
  });
}

export function parseShardInterruptResult(
  value: unknown,
  expectedShardId: string,
  expectedInteractionId: string | null,
): { interrupted: boolean; interactionId: string } | undefined {
  if (!isRecord(value)
    || !hasExactKeys(value, ['interrupted', 'interactionId', 'attribution'])
    || typeof value.interrupted !== 'boolean'
    || typeof value.interactionId !== 'string'
    || value.interactionId !== expectedInteractionId) return undefined;
  return parseShardAttribution(value.attribution, expectedShardId)
    ? { interrupted: value.interrupted, interactionId: value.interactionId }
    : undefined;
}

function validNoReply(value: unknown): boolean {
  if (!isRecord(value)
    || !hasExactKeys(
      value,
      ['schemaVersion', 'disposition', 'source', 'auditId', 'decidedAt', 'turnId'],
      ['requestId', 'channelId', 'toolCallId', 'reason'],
    )
    || value.schemaVersion !== 1 || value.disposition !== 'intentional_no_reply'
    || value.source !== 'response_control_tool' || typeof value.auditId !== 'string'
    || value.auditId.length === 0 || value.auditId.length > 256
    || !Number.isSafeInteger(value.decidedAt) || Number(value.decidedAt) < 0
    || typeof value.turnId !== 'string' || value.turnId.length === 0 || value.turnId.length > 256) return false;
  return ['requestId', 'channelId', 'toolCallId', 'reason'].every((key) => {
    const entry = value[key];
    return entry === undefined || (typeof entry === 'string' && entry.length > 0 && entry.length <= 2048);
  });
}

export function parseInterruptResult(
  value: unknown,
  expectedInteractionId: string | null,
): { interrupted: boolean; interactionId: string } | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['interrupted', 'interactionId'])
    || typeof value.interrupted !== 'boolean' || typeof value.interactionId !== 'string'
    || value.interactionId !== expectedInteractionId) return undefined;
  return { interrupted: value.interrupted, interactionId: value.interactionId };
}

export function parseConfirmationResolution(value: unknown): { id: string; status: ApprovalResolvedStatus } | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['id', 'status', 'message', 'executed'])
    || typeof value.id !== 'string' || !ID.test(value.id) || typeof value.message !== 'string'
    || typeof value.executed !== 'boolean') return undefined;
  const status: ApprovalResolvedStatus | undefined = value.status === 'approved' ? 'approved'
    : value.status === 'denied' ? 'denied'
      : value.status === 'expired' ? 'expired'
        : value.status === 'failed' || value.status === 'not_found' || value.status === 'modified'
          ? 'blocked'
          : undefined;
  return status ? { id: value.id, status } : undefined;
}

export function parseArtifactPreview(
  value: unknown,
  expectedArtifactId: string | undefined,
): { artifactId: string; mediaType: string; dataBase64: string } | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['artifactId', 'mediaType', 'sizeBytes', 'dataBase64'])
    || value.artifactId !== expectedArtifactId || typeof value.artifactId !== 'string'
    || typeof value.mediaType !== 'string' || value.mediaType.length === 0 || value.mediaType.length > 256
    || !Number.isSafeInteger(value.sizeBytes) || Number(value.sizeBytes) < 0
    || typeof value.dataBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.dataBase64)) {
    return undefined;
  }
  return { artifactId: value.artifactId, mediaType: value.mediaType, dataBase64: value.dataBase64 };
}

export function mapCapabilities(
  physical: readonly string[],
  telemetry: readonly string[],
): SatelliteCapabilities {
  const input: SatelliteInputCapability[] = [
    ...(physical.includes('text') ? ['text' as const] : []),
    ...(physical.includes('audio_input') ? ['microphone_pcm' as const] : []),
    ...(physical.includes('speech_to_text') ? ['final_transcript' as const] : []),
  ];
  const output: SatelliteOutputCapability[] = [
    'text',
    ...(physical.includes('audio_output') ? ['streamed_audio' as const] : []),
    ...(telemetry.includes('artifacts') ? ['artifact' as const] : []),
    ...(telemetry.includes('tool_activity') ? ['tool_activity' as const] : []),
  ];
  return {
    input,
    output,
    control: [
      ...(physical.includes('text') ? ['interrupt' as const] : []),
      ...(telemetry.includes('approvals') ? ['approvals' as const] : []),
      ...(physical.includes('touch') ? ['touch' as const] : []),
    ],
    safety: ['confirmation_required', 'local_only'],
  };
}

export function cloneGatewaySession(session: SatelliteHubSession): SatelliteHubSession {
  return {
    ...session,
    ...(session.eventCapabilities
      ? { eventCapabilities: [...session.eventCapabilities] }
      : {}),
    ...(session.place ? { place: { ...session.place } } : {}),
    ...(session.shards ? { shards: session.shards.map(entry => ({ ...entry })) } : {}),
    ...(session.capabilities ? {
      capabilities: {
        input: [...(session.capabilities.input ?? [])],
        output: [...(session.capabilities.output ?? [])],
        control: [...(session.capabilities.control ?? [])],
        safety: [...(session.capabilities.safety ?? [])],
      },
    } : {}),
  };
}

export async function decodeSocketText(raw: unknown): Promise<string | null> {
  const payload = isRecord(raw) && 'data' in raw ? raw.data : raw;
  if (typeof payload === 'string') return payload;
  if (payload instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(payload));
  if (ArrayBuffer.isView(payload)) {
    return new TextDecoder().decode(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
  }
  if (typeof Blob !== 'undefined' && payload instanceof Blob) return await payload.text();
  return null;
}
