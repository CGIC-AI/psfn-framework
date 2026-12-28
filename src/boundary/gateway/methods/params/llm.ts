import { Type } from '@sinclair/typebox';
import { COMPANION_UPLOAD_BYTES } from '../../../../shared/contracts/companion-attachments.js';
import { RUNTIME_LANE_CLASSES } from '../../../../shared/contracts/runtime-lanes.js';
import { DECISION_SITE_IDS } from '../../../../system/config/decision-backend-config.js';

import {
  correlationProperties,
  correlatedParams,
  emptyParams,
  enumSchema,
  gatewayDecoder,
  nonEmptyCanonicalString,
  optionalBoolean,
  optionalCanonicalUuid,
  optionalNumber,
  optionalString,
  strictObject,
  unknownRecord,
} from './schema.js';

const embeddingUsageProvenance = strictObject({
  callType: enumSchema(['chat', 'tool', 'memory', 'summary', 'background', 'scheduled']),
  purpose: nonEmptyCanonicalString,
  originType: enumSchema(['chat', 'tool', 'memory', 'summary', 'background', 'scheduled']),
  originStage: nonEmptyCanonicalString,
  service: nonEmptyCanonicalString,
  process: nonEmptyCanonicalString,
  runtimeLaneClass: enumSchema(Object.values(RUNTIME_LANE_CLASSES)),
  workloadType: nonEmptyCanonicalString,
  workloadId: nonEmptyCanonicalString,
});

// Picked from the correlation schema, not spread: a decision row carries its
// lane and ids only, never ICP correlation or charge lineage.
const decisionUsageAttribution = strictObject({
  sessionId: correlationProperties.sessionId,
  turnId: correlationProperties.turnId,
  requestId: correlationProperties.requestId,
  channelId: correlationProperties.channelId,
  channelType: correlationProperties.channelType,
  callType: correlationProperties.callType,
  chargeLane: correlationProperties.chargeLane,
  runtimeLaneClass: Type.Optional(enumSchema(Object.values(RUNTIME_LANE_CLASSES))),
});

const decisionQuestion = Type.Union([
  strictObject({
    type: Type.Literal('noul'),
    instructions: Type.String(),
    criteria: Type.Optional(strictObject({ true: Type.String(), false: Type.String() })),
  }),
  strictObject({
    type: Type.Literal('choice'),
    instructions: Type.String(),
    criteria: Type.Record(Type.String(), Type.String()),
  }),
  strictObject({
    type: Type.Literal('score'),
    instructions: Type.String(),
    criteria: Type.Array(Type.String(), { minItems: 1 }),
  }),
]);

const gatewayLLMContentBlock = Type.Union([
  strictObject({
    type: Type.Literal('text'),
    text: Type.String(),
    textSignature: optionalString,
  }),
  strictObject({
    type: Type.Literal('image'),
    data: Type.String(),
    mimeType: Type.String(),
  }),
  strictObject({
    type: Type.Literal('thinking'),
    thinking: Type.String(),
    thinkingSignature: optionalString,
    redacted: optionalBoolean,
  }),
  strictObject({
    type: Type.Literal('toolCall'),
    id: Type.String(),
    name: Type.String(),
    arguments: unknownRecord,
    argumentsError: optionalString,
    thoughtSignature: optionalString,
  }),
  strictObject({
    type: Type.Literal('gateway_image_ref'),
    handle: Type.String(),
  }),
]);
const messageContent = Type.Union([
  Type.String(),
  Type.Array(gatewayLLMContentBlock),
]);
const gatewayConversationMessage = strictObject({
  role: enumSchema(['user', 'assistant', 'system']),
  content: messageContent,
  messageClass: Type.Optional(enumSchema(['systemNote', 'internalWhisper'])),
  provenance: Type.Optional(unknownRecord),
});
const gatewayProducedAssistantMessage = strictObject({
  role: Type.Literal('assistant'),
  content: messageContent,
  api: nonEmptyCanonicalString,
  provider: nonEmptyCanonicalString,
  model: nonEmptyCanonicalString,
  provenance: Type.Optional(unknownRecord),
});
const gatewayToolResultMessage = strictObject({
  role: Type.Literal('toolResult'),
  toolCallId: Type.String(),
  toolName: Type.String(),
  content: Type.Array(Type.Union([
    strictObject({
      type: Type.Literal('text'),
      text: Type.String(),
      textSignature: optionalString,
    }),
    strictObject({
      type: Type.Literal('image'),
      data: Type.String(),
      mimeType: Type.String(),
    }),
    strictObject({
      type: Type.Literal('gateway_image_ref'),
      handle: Type.String(),
    }),
  ])),
  isError: Type.Boolean(),
  provenance: Type.Optional(unknownRecord),
});
const gatewayMessage = Type.Union([
  gatewayConversationMessage,
  gatewayProducedAssistantMessage,
  gatewayToolResultMessage,
]);
const toolSchema = strictObject({
  name: Type.String(),
  description: Type.String(),
  inputSchema: unknownRecord,
});
const accounting = strictObject({
  logicalCallId: Type.String(),
  attempt: Type.Integer(),
  retryOwner: Type.Optional(Type.Literal('caller')),
});
const llmCommon = {
  ...correlationProperties,
  cancellationId: optionalCanonicalUuid(),
  // The gateway deliberately tolerates omitted routing hints and resolves its
  // configured defaults. Several in-process and older wire callers rely on
  // that behavior even though the public protocol still declares both fields.
  model: optionalString,
  provider: optionalString,
  pin: optionalBoolean,
  slotKey: optionalString,
  slotRequired: optionalBoolean,
  zdrOnly: optionalBoolean,
  messages: Type.Array(gatewayMessage),
  systemPrompt: Type.String(),
  promptCacheBoundaries: Type.Optional(unknownRecord),
  maxTokens: optionalNumber,
  contextWindow: optionalNumber,
  thinkingEnabled: optionalBoolean,
  thinkingEffort: Type.Optional(enumSchema(['minimal', 'low', 'medium', 'high', 'xhigh'])),
  temperature: optionalNumber,
  topP: optionalNumber,
  topK: optionalNumber,
  repetitionPenalty: optionalNumber,
  frequencyPenalty: optionalNumber,
  accounting: Type.Optional(accounting),
  workSpec: Type.Optional(unknownRecord),
};

export const llmMethodParamDecoders = {
  'llm.chat': gatewayDecoder('llm.chat', strictObject({
    ...llmCommon,
    stream: optionalBoolean,
    streamId: optionalCanonicalUuid(),
    tools: Type.Optional(Type.Array(toolSchema)),
    mcpOutboundSensitivity: Type.Optional(enumSchema([
      'public', 'personal', 'intimate', 'confidential',
    ])),
  })),
  'llm.complete': gatewayDecoder('llm.complete', strictObject({
    ...llmCommon,
    videoInput: Type.Optional(strictObject({
      mimeType: enumSchema(['video/mp4', 'video/quicktime', 'video/webm']),
      data: Type.String({ maxLength: Math.ceil(COMPANION_UPLOAD_BYTES / 3) * 4 }),
    })),
    purpose: enumSchema([
      'chat', 'background', 'memory', 'context', 'extraction', 'summary', 'reasoning',
      'import_processing', 'vision', 'decision',
    ]),
  })),
  'llm.embed': gatewayDecoder('llm.embed', correlatedParams({
    texts: Type.Array(Type.String()),
    cancellationId: optionalCanonicalUuid(),
    usageProvenance: Type.Optional(embeddingUsageProvenance),
  })),
  'llm.cancel': gatewayDecoder('llm.cancel', strictObject({
    cancellationId: Type.String(),
    companionId: optionalString,
  })),
  'llm.decide': gatewayDecoder('llm.decide', strictObject({
    siteId: enumSchema(DECISION_SITE_IDS),
    state: unknownRecord,
    questions: Type.Record(Type.String(), decisionQuestion),
    companionId: optionalString,
    telemetryVisibility: Type.Optional(enumSchema(['operator_visible', 'companion_private'])),
    usageAttribution: Type.Optional(decisionUsageAttribution),
  })),
  'llm.discover_models': gatewayDecoder('llm.discover_models', emptyParams),
  'llm.invalidate_model_discovery': gatewayDecoder('llm.invalidate_model_discovery', emptyParams),
} as const;
