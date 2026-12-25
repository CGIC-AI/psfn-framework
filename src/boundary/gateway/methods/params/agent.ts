import { JSONRPCErrorCode, JSONRPCErrorException } from 'json-rpc-2.0';
import { Type } from '@sinclair/typebox';
import { parseExternalMemoryExecuteParams } from '../../../../shared/contracts/external-memory.js';

import type { SatelliteResponseEligibilityRpcParams } from '../../../../channels/api/types.js';
import { CHANNEL_TYPES } from '../../../../shared/contracts/channel-types.js';
import {
  COMPANION_SCREEN_BACKDROPS,
  COMPANION_SCREEN_DRAWN,
  COMPANION_SCREEN_FIGURES,
  COMPANION_SCREEN_FORMS,
  COMPANION_SCREEN_SHOTS,
} from '../../../../shared/contracts/companion-screen.js';
import {
  COMPANION_SIGHT_MAX_BASE64_CHARACTERS,
  COMPANION_SIGHT_MAX_VIEWS,
  COMPANION_SIGHT_SOURCES,
} from '../../../../shared/contracts/companion-sight.js';
import { EMBODIMENT_LIGHTS } from '../../../../shared/contracts/embodiment-action.js';
import { parseTurnPerformanceEvent } from '../../../../shared/telemetry/turn-performance.js';
import type { TurnPerformanceIngestParams } from '../../protocol.js';
import {
  agentDecoder,
  attachment,
  checkedDecoder,
  emptyParams,
  enumSchema,
  nonEmptyCanonicalString,
  nonNegativeInteger,
  optionalBoolean,
  optionalNumber,
  optionalString,
  strictObject,
  stringRecord,
  unknownRecord,
} from './schema.js';

const companionScreen = strictObject({
  form: enumSchema(COMPANION_SCREEN_FORMS),
  shot: enumSchema(COMPANION_SCREEN_SHOTS),
  backdrop: enumSchema(COMPANION_SCREEN_BACKDROPS),
  light: enumSchema(EMBODIMENT_LIGHTS),
  figure: enumSchema(COMPANION_SCREEN_FIGURES),
  drawn: enumSchema(COMPANION_SCREEN_DRAWN),
});

const companionView = strictObject({
  source: enumSchema(COMPANION_SIGHT_SOURCES),
  jpegBase64: Type.String({ minLength: 1, maxLength: COMPANION_SIGHT_MAX_BASE64_CHARACTERS }),
});

const voiceFrame = {
  correlationId: nonEmptyCanonicalString,
  streamId: nonEmptyCanonicalString,
  sequence: nonNegativeInteger,
  metadata: Type.Optional(unknownRecord),
};
const substrateMessage = strictObject({
  id: Type.String(),
  channelId: Type.String(),
  channelType: enumSchema(CHANNEL_TYPES),
  authorId: Type.String(),
  authorName: Type.String(),
  content: Type.String(),
  attachments: Type.Optional(Type.Array(attachment)),
  timestamp: Type.Union([Type.String(), Type.Object({}, { additionalProperties: true })]),
  isDirectMessage: optionalBoolean,
  replyToMessageId: optionalString,
  routing: Type.Optional(unknownRecord),
});
const apiPrincipal = strictObject({
  id: Type.String(),
  mode: enumSchema(['api_key', 'insecure_local']),
  scope: Type.Optional(enumSchema(['satellite', 'testing_harness'])),
});

export const agentMethodParamDecoders = {
  'memory.external.execute': (params: unknown) => {
    try { return parseExternalMemoryExecuteParams(params); } catch {
      throw new JSONRPCErrorException('memory.external.execute received invalid params', JSONRPCErrorCode.InvalidParams);
    }
  },
  'memory.deletion.snapshot': agentDecoder('memory.deletion.snapshot', strictObject({ proposalId: nonEmptyCanonicalString })),
  'memory.deletion.partner_alerted': agentDecoder('memory.deletion.partner_alerted', strictObject({ proposalId: nonEmptyCanonicalString })),
  'memory.deletion.resolve': agentDecoder('memory.deletion.resolve', strictObject({
    proposalId: nonEmptyCanonicalString, decision: enumSchema(['approve', 'deny']), operatorId: nonEmptyCanonicalString,
  })),
  'contact.authority.snapshot': agentDecoder('contact.authority.snapshot', strictObject({
    contactId: nonEmptyCanonicalString, providerSubjectId: nonEmptyCanonicalString,
  })),
  'voice.handleMessage': agentDecoder('voice.handleMessage', strictObject({ message: substrateMessage })),
  'voice.stream.start': agentDecoder('voice.stream.start', strictObject({ ...voiceFrame, message: substrateMessage })),
  'voice.stream.chunk': agentDecoder('voice.stream.chunk', strictObject({ ...voiceFrame, text: Type.String() })),
  'voice.stream.end': agentDecoder('voice.stream.end', strictObject(voiceFrame)),
  'voice.stream.cancel': agentDecoder('voice.stream.cancel', strictObject({ ...voiceFrame, reason: optionalString })),
  'api.chat.completion': agentDecoder('api.chat.completion', strictObject({
    requestId: nonEmptyCanonicalString, request: unknownRecord, principal: apiPrincipal, headers: stringRecord,
    clientCert: Type.Optional(unknownRecord), hubDevicePrincipal: Type.Optional(unknownRecord),
    hubDeviceAttachment: Type.Optional(unknownRecord), browserAttachment: Type.Optional(unknownRecord),
    companionUiCapability: Type.Optional(unknownRecord),
    companionUiPage: Type.Optional(strictObject({
      heard: Type.Boolean(), seen: Type.Boolean(), screen: Type.Optional(companionScreen),
      views: Type.Optional(Type.Array(companionView, { maxItems: COMPANION_SIGHT_MAX_VIEWS })),
    })),
    fleetGardenContact: Type.Optional(strictObject({
      principalId: nonEmptyCanonicalString, contactId: nonEmptyCanonicalString,
    })),
    timeoutMs: optionalNumber, performance: Type.Optional(strictObject({
      receivedMonotonicAtMs: Type.Number(), receivedTimestampMs: Type.Number(),
    })),
  })),
  'api.chat.cancel': agentDecoder('api.chat.cancel', strictObject({
    requestId: nonEmptyCanonicalString, withdrawn: optionalBoolean,
  })),
  'api.companion-ui.shard.action': agentDecoder('api.companion-ui.shard.action', strictObject({
    requestId: nonEmptyCanonicalString, principal: apiPrincipal, headers: stringRecord,
    browserAttachment: unknownRecord, companionUiCapability: unknownRecord,
  })),
  'api.companion-ui.key-shard.action': agentDecoder('api.companion-ui.key-shard.action', strictObject({
    requestId: nonEmptyCanonicalString, principal: apiPrincipal,
    connectionId: nonEmptyCanonicalString, rawBodyBase64Url: nonEmptyCanonicalString,
  })),
  'shard.directory.owner': agentDecoder('shard.directory.owner', strictObject({ shardId: nonEmptyCanonicalString })),
  'api.telemetry.ingest': agentDecoder('api.telemetry.ingest', strictObject({ event: unknownRecord })),
  'api.health': agentDecoder('api.health', emptyParams),
  'satellite.response.eligibility': checkedDecoder<SatelliteResponseEligibilityRpcParams>(
    'satellite.response.eligibility', strictObject({
    canonicalContactId: nonEmptyCanonicalString, channelId: nonEmptyCanonicalString,
    }),
  ),
  'telemetry.turn.performance': (params: unknown): TurnPerformanceIngestParams => {
    const wrapper = agentDecoder('telemetry.turn.performance', strictObject({ event: unknownRecord }))(params);
    return { event: parseTurnPerformanceEvent(wrapper.event) };
  },
} as const;
