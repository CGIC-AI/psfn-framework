// ── Event Bridge ──
// Bridges pi-agent-core's AgentEvent stream to our EventBus.
// Persistent subscription — set/clear channel around each prompt call.

import type { Agent, AgentEvent } from '../../boundary/pi-agent/index.js';
import type { ToolCall } from '@earendil-works/pi-ai';
import type { EventBus } from '../../shared/event-bus.js';
import type { CorrelationMetadata, ObservabilityCallType } from '../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  createStreamingHistoryStampStripper,
  type StreamingHistoryStampStripper,
} from '../../shared/utils/history-stamp-hygiene.js';
import { emitTurnPerformance } from '../../shared/telemetry/turn-performance.js';
import {
  isToolCallErrorOutcome,
  resolveToolCallOutcome,
} from '../../shared/contracts/tool-call-outcome.js';
import {
  createPseudoToolCallStreamGuard,
  type PseudoToolCallStreamGuard,
} from './pseudo-tool-call-guard.js';

const log = createComponentLogger('EventBridge');

interface EventBridgeChannel extends Partial<Pick<
  CorrelationMetadata,
  'turnId' | 'requestId' | 'callType' | 'purpose' | 'originType' | 'originStage'
>> {
  /** Nobody else follows what she thinks. */
  privateThinking?: boolean;
}

export interface EventBridge {
  /**
   * Set the active channel before calling agent.prompt(). A call to one of
   * `registeredToolNames` that the model writes as text is not streamed.
   */
  setChannel(
    channelId: string,
    correlation?: EventBridgeChannel,
    registeredToolNames?: readonly string[],
  ): number;
  /** Clear the active channel after prompt completes */
  clearChannel(token?: number): void;
  /** Unsubscribe from Agent events */
  destroy(): void;
}

/** The bridge for a turn in which she is shown something: her thoughts repeat it. */
export function withPrivateThinking(bridge: EventBridge): EventBridge {
  return {
    ...bridge,
    setChannel: (channelId, correlation, toolNames) => (
      bridge.setChannel(channelId, { ...correlation, privateThinking: true }, toolNames)
    ),
  };
}

/**
 * Create a persistent bridge from pi-agent-core Agent events to our EventBus.
 *
 * Maps:
 * - message_update (text_start/text_delta) → agent.stream.delta
 * - message_update (thinking_delta) → agent.stream.thinking
 * - message_update (toolcall_start) → agent.toolcall.start
 * - message_update (toolcall_delta) → agent.toolcall.delta
 * - message_update (toolcall_end) → agent.toolcall.end
 * - tool_execution_start → agent.tool.start
 * - tool_execution_end → agent.tool.end
 *
 * Events are only emitted when a channel is active (between setChannel/clearChannel).
 */
export function createEventBridge(agent: Agent, eventBus: EventBus): EventBridge {
  let nextContextToken = 1;
  // Fail-safe strip of mimicked history stamps on the delta stream
  // (psfn-framework-2x37.10): the OpenAI-compatible streaming API delivers
  // the reply as raw deltas with no final-text reconciliation, so the strip
  // applied to the accepted turn text alone cannot cover it. Text blocks of a
  // message stream sequentially, so one active stripper suffices: text_start
  // resets it, text_end or message_end flushes withheld chars. A stale stripper
  // left by an aborted block is discarded, never flushed into a later block's
  // stream.
  let activeTextStripper: StreamingHistoryStampStripper | null = null;
  // Whoever reads the stream reads one text, whatever she did between two parts
  // of it: a later message of the same turn begins a new paragraph.
  let turnWithText: string | undefined;
  let messageBegins = false;
  const contextStack: Array<{
    token: number;
    channelId: string;
    turnId?: string;
    requestId?: string;
    callType?: ObservabilityCallType;
    purpose?: string;
    originType?: ObservabilityCallType;
    originStage?: string;
    privateThinking: boolean;
    firstTextCommitted: boolean;
    // Ahead of the stripper on every delta: all live readers of the reply, the
    // voice path included, listen behind this bridge (psfn-framework-kdn5s).
    pseudoToolCallGuard: PseudoToolCallStreamGuard;
  }> = [];

  const unsub = agent.subscribe((event: AgentEvent) => {
    const currentContext = contextStack.at(-1);
    if (currentContext === undefined) return;
    const {
      channelId,
      turnId,
      requestId,
      callType,
      purpose,
      originType,
      originStage,
      pseudoToolCallGuard,
    } = currentContext;
    const shardId = resolveShardId(channelId);
    const withCorrelation = (
      type: 'chat' | 'tool',
      eventPurpose: string,
    ) => ({
      ...(turnId ? { turnId } : {}),
      ...(requestId ? { requestId } : {}),
      callType: type === 'chat' ? (callType ?? 'chat') : 'tool',
      purpose: purpose ?? eventPurpose,
      originType: type === 'chat'
        ? (originType ?? callType ?? 'chat')
        : (originType ?? callType ?? 'tool'),
      originStage: originStage ?? purpose ?? eventPurpose,
    });
    const emitTextDelta = (delta: string): void => {
      // What she writes in answer to internal notes is not part of the reply (psfn-framework-ay73).
      if (delta.length === 0 || hasLeftUserFacingPart(agent)) return;
      const text = messageBegins && turnId !== undefined && turnWithText === turnId ? `\n\n${delta}` : delta;
      messageBegins = false;
      turnWithText = turnId;
      void eventBus.emit('agent.stream.delta', {
        channelId,
        text,
        ...withCorrelation('chat', 'stream_text_delta'),
      }).catch(err => log.warn('EventBus emit failed', { event: 'agent.stream.delta', error: String(err) }));
      if (currentContext.firstTextCommitted) return;
      currentContext.firstTextCommitted = true;
      const traceId = requestId ?? turnId;
      if (!traceId) return;
      void emitTurnPerformance(eventBus, {
        traceId,
        stage: 'first_text_committed',
        channelId,
        ...(turnId ? { turnId } : {}),
        ...(requestId ? { requestId } : {}),
      }).catch(err => log.warn('EventBus emit failed', {
        event: 'agent.turn.performance',
        error: String(err),
      }));
    };

    switch (event.type) {
      case 'message_start':
        // What a message that broke off still held back stays with it.
        pseudoToolCallGuard.flush();
        activeTextStripper = null;
        messageBegins = true;
        break;
      case 'message_end':
        // The provider stream adapter sends no text_end, so this is where a
        // reply that ends in withheld text gets the rest of it.
        activeTextStripper ??= createStreamingHistoryStampStripper();
        emitTextDelta(activeTextStripper.push(pseudoToolCallGuard.flush()) + activeTextStripper.flush());
        activeTextStripper = null;
        break;
      case 'message_update': {
        const delta = event.assistantMessageEvent;
        if (delta.type === 'text_start') {
          activeTextStripper = createStreamingHistoryStampStripper();
          const text = getTextFromPartial(delta.partial, delta.contentIndex);
          emitTextDelta(activeTextStripper.push(pseudoToolCallGuard.push(text)));
        } else if (delta.type === 'text_delta') {
          // A delta without a preceding text_start means the context attached
          // mid-stream; a fresh stripper still starts at a line start, which
          // is the fail-safe reading for stamp mimicry.
          activeTextStripper ??= createStreamingHistoryStampStripper();
          emitTextDelta(activeTextStripper.push(pseudoToolCallGuard.push(delta.delta)));
        } else if (delta.type === 'text_end') {
          const withheld = activeTextStripper?.flush() ?? '';
          activeTextStripper = null;
          emitTextDelta(withheld);
        } else if (delta.type === 'thinking_delta') {
          if (currentContext.privateThinking) return;
          eventBus.emit('agent.stream.thinking', {
            channelId,
            text: delta.delta,
            ...withCorrelation('chat', 'stream_thinking_delta'),
          }).catch(err => log.warn('EventBus emit failed', { event: 'agent.stream.thinking', error: String(err) }));
        } else if (delta.type === 'toolcall_start') {
          const toolCall = getToolCallFromPartial(delta.partial, delta.contentIndex);
          eventBus.emit('agent.toolcall.start', {
            channelId,
            contentIndex: delta.contentIndex,
            ...(toolCall?.id ? { toolCallId: toolCall.id } : {}),
            ...(toolCall?.name ? { toolName: toolCall.name } : {}),
            ...(shardId ? { shardId } : {}),
            ...withCorrelation('tool', 'tool_call_stream'),
          }).catch(err => log.warn('EventBus emit failed', { event: 'agent.toolcall.start', error: String(err) }));
        } else if (delta.type === 'toolcall_delta') {
          const toolCall = getToolCallFromPartial(delta.partial, delta.contentIndex);
          eventBus.emit('agent.toolcall.delta', {
            channelId,
            contentIndex: delta.contentIndex,
            delta: delta.delta,
            ...(toolCall?.id ? { toolCallId: toolCall.id } : {}),
            ...(toolCall?.name ? { toolName: toolCall.name } : {}),
            ...(shardId ? { shardId } : {}),
            ...withCorrelation('tool', 'tool_call_stream'),
          }).catch(err => log.warn('EventBus emit failed', { event: 'agent.toolcall.delta', error: String(err) }));
        } else if (delta.type === 'toolcall_end') {
          const toolName = delta.toolCall.name;
          eventBus.emit('agent.toolcall.end', {
            channelId,
            contentIndex: delta.contentIndex,
            toolCallId: delta.toolCall.id,
            toolName,
            arguments: delta.toolCall.arguments as Record<string, unknown>,
            ...(shardId ? { shardId } : {}),
            ...withCorrelation('tool', 'tool_call_stream'),
          }).catch(err => log.warn('EventBus emit failed', { event: 'agent.toolcall.end', error: String(err) }));
        }
        break;
      }
      case 'tool_execution_start': {
        const toolName = event.toolName;
        eventBus.emit('agent.tool.start', {
          channelId,
          toolCallId: event.toolCallId,
          toolName,
          ...(shardId ? { shardId } : {}),
          ...withCorrelation('tool', 'tool_execution'),
        }).catch(err => log.warn('EventBus emit failed', { event: 'agent.tool.start', error: String(err) }));
        break;
      }
      case 'tool_execution_end': {
        const toolName = event.toolName;
        const reportedError = event.isError || hasToolResultError(event.result);
        const outcome = resolveToolCallOutcome({
          outcome: (event as unknown as { outcome?: unknown }).outcome,
          details: event.result.details,
          isError: reportedError,
        }) ?? 'execution_failure';
        const isError = isToolCallErrorOutcome(outcome);
        const errorMessage = extractToolErrorMessage(event.result);
        eventBus.emit('agent.tool.end', {
          channelId,
          toolCallId: event.toolCallId,
          toolName,
          outcome,
          isError,
          ...(isError && errorMessage ? { errorMessage } : {}),
          ...(shardId ? { shardId } : {}),
          ...withCorrelation('tool', 'tool_execution'),
        }).catch(err => log.warn('EventBus emit failed', { event: 'agent.tool.end', error: String(err) }));
        break;
      }
    }
  });

  return {
    setChannel(
      channelId: string,
      correlation?: EventBridgeChannel,
      registeredToolNames: readonly string[] = [],
    ) {
      const token = nextContextToken++;
      contextStack.push({
        token,
        channelId,
        ...(correlation?.turnId ? { turnId: correlation.turnId } : {}),
        ...(correlation?.requestId ? { requestId: correlation.requestId } : {}),
        ...(correlation?.callType ? { callType: correlation.callType } : {}),
        ...(correlation?.purpose ? { purpose: correlation.purpose } : {}),
        ...(correlation?.originType ? { originType: correlation.originType } : {}),
        ...(correlation?.originStage ? { originStage: correlation.originStage } : {}),
        privateThinking: correlation?.privateThinking === true,
        firstTextCommitted: false,
        pseudoToolCallGuard: createPseudoToolCallStreamGuard(registeredToolNames),
      });
      return token;
    },
    clearChannel(token?: number) {
      if (contextStack.length === 0) {
        return;
      }
      if (token === undefined) {
        contextStack.pop();
        return;
      }
      const index = contextStack.findIndex(entry => entry.token === token);
      if (index === -1) {
        return;
      }
      contextStack.splice(index, 1);
    },
    destroy() {
      contextStack.length = 0;
      unsub();
    },
  };
}

function hasLeftUserFacingPart(agent: Agent): boolean {
  const state = agent.state as { userFacingBoundaryIndex?: number | null };
  return typeof state.userFacingBoundaryIndex === 'number';
}

function resolveShardId(channelId: string): string | undefined {
  if (!channelId.startsWith('shard:')) return undefined;
  const shardId = channelId.slice('shard:'.length).trim();
  return shardId.length > 0 ? shardId : undefined;
}

function getToolCallFromPartial(partial: { content?: unknown[] }, contentIndex: number): ToolCall | undefined {
  const block = partial.content?.[contentIndex];
  if (!block || typeof block !== 'object') return undefined;
  if ((block as { type?: string }).type !== 'toolCall') return undefined;
  return block as ToolCall;
}

function getTextFromPartial(partial: { content?: unknown[] }, contentIndex: number): string {
  const block = partial.content?.[contentIndex];
  if (!block || typeof block !== 'object') return '';
  if ((block as { type?: unknown }).type !== 'text') return '';
  const text = (block as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

function hasToolResultError(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== 'object') return false;
  return (details as { isError?: unknown }).isError === true;
}

function extractToolErrorMessage(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const content = (result as { content?: unknown[] }).content;
  if (!Array.isArray(content)) return undefined;
  const textBlock = content.find((entry) => (
    entry
    && typeof entry === 'object'
    && (entry as { type?: unknown }).type === 'text'
    && typeof (entry as { text?: unknown }).text === 'string'
  )) as { text?: string } | undefined;
  const trimmed = textBlock?.text?.trim();
  return trimmed ? trimmed : undefined;
}
