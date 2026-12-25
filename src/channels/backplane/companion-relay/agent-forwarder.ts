import { parseEmbodimentAction } from '../../../shared/contracts/embodiment-action.js';
import type { EventBus } from '../../../shared/event-bus.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { redactEmotionSnapshot, redactToolActivity } from './redaction.js';
import type { CompanionRelayPublishParams } from './relay.js';
import type { ToolCallOutcome } from '../../../shared/contracts/tool-call-outcome.js';

const log = createComponentLogger('CompanionEventForwarder');

export interface CompanionEventPublishPort {
  publishCompanionEvent(params: CompanionRelayPublishParams): void;
}

function projectToolActivityPhase(
  outcome: ToolCallOutcome,
): 'completed' | 'failed' | 'rejected' | 'skipped' {
  switch (outcome) {
    case 'success':
      return 'completed';
    case 'execution_failure':
      return 'failed';
    case 'validation_rejection':
    case 'policy_denial':
      return 'rejected';
    case 'duplicate_skip':
    case 'dependency_skip':
      return 'skipped';
    // lpxg3.2 degraded evidence: the call ran but returned less than it asked
    // for. A hold is a rejection of the CONTENT, a missing screening verdict is
    // a failure to deliver, and a partial read did complete.
    case 'content_withheld':
      return 'rejected';
    case 'screening_unavailable':
      return 'failed';
    case 'partial_result':
      return 'completed';
  }
}

/**
 * Agent-process side of the companion relay (w9hj.1).
 *
 * Sources tool lifecycle and artifact events from the typed agent event bus,
 * applies redaction AT EMISSION (before anything crosses the process
 * boundary), and forwards the redacted payloads to the gateway relay over
 * the existing gateway RPC connection. Publish failures are logged loudly —
 * the turn itself is never blocked on relay delivery.
 */
export function attachCompanionEventForwarder(options: {
  eventBus: EventBus;
  publisher: CompanionEventPublishPort;
}): () => void {
  const publish = (params: CompanionRelayPublishParams): void => {
    try {
      options.publisher.publishCompanionEvent(params);
    } catch (error) {
      log.error('Failed to forward companion event to gateway relay', {
        kind: params.kind,
        error: toErrorMessage(error),
      });
    }
  };

  const unsubscribes = [
    options.eventBus.on('agent.tool.start', ({ channelId, toolCallId, toolName }) => {
      publish({
        kind: 'tool.activity',
        payload: redactToolActivity({
          toolCallId,
          toolName,
          phase: 'started',
          timestampMs: Date.now(),
        }),
        ...(channelId ? { channelId } : {}),
      });
    }),
    options.eventBus.on('agent.tool.end', ({ channelId, toolCallId, toolName, outcome }) => {
      publish({
        kind: 'tool.activity',
        payload: redactToolActivity({
          toolCallId,
          toolName,
          phase: projectToolActivityPhase(outcome),
          outcome,
          timestampMs: Date.now(),
        }),
        ...(channelId ? { channelId } : {}),
      });
    }),
    options.eventBus.on('companion.artifact.created', ({ payload, preview, channelId }) => {
      publish({
        kind: 'artifact.created',
        payload,
        ...(preview ? { preview } : {}),
        ...(channelId ? { channelId } : {}),
      });
    }),
    options.eventBus.on(
      'agent.emotion.snapshot',
      ({ trigger, vad, mood, discrete, confidence, acacAxisScores, channelId, timestamp }) => {
        publish({
          kind: 'emotion.snapshot',
          payload: redactEmotionSnapshot({
            trigger,
            vad,
            mood,
            discrete,
            confidence,
            ...(acacAxisScores ? { acacAxisScores } : {}),
            timestampMs: timestamp,
          }),
          ...(channelId ? { channelId } : {}),
        });
      },
    ),
    // The contract function is the whitelist here: anything else an emitter put
    // on the event stays in this process.
    options.eventBus.on('agent.embodiment.action', (action) => {
      publish({ kind: 'embodiment.action', payload: parseEmbodimentAction(action) });
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribes.splice(0)) {
      unsubscribe();
    }
  };
}
