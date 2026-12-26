import { EventStream, type AssistantMessage, type ToolCall, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, SubstrateStreamFn } from '../../boundary/pi-agent/index.js';
import type { AgentLoopErrorEvent, ScheduledAgentEvent } from './agent-loop-events.js';
import type { LLMSystemPromptCacheBoundaries } from '../../shared/contracts/runtime.js';
import { MESSAGE_CLASSES } from './message-classes.js';
import type { SystemNoteMessage } from './messages.js';
import {
  createToolCallExecutionGuard,
  executeToolCallsWithScheduler,
  type ToolCallSchedulerOptions,
} from './tool-call-scheduler.js';
import {
  AGENT_LOOP_ASSISTANT_STEP_CHECK_IN_AT,
  ParentTurnContinuationFuse,
} from './turn-limits.js';
import { RESPONSE_CONTROL_TOOL_NAME } from '../../shared/agent-response-disposition.js';
import { EMBODY_TOOL_NAME } from '../session/body-movement.js';
import { isRecord } from '../../shared/utils/types.js';

type LiveToolAgentContext = AgentContext & {
  systemPrompt: string;
  getTools?: () => AgentTool<any>[] | undefined;
  /** Compact provider wire schemas (Hybrid Code Mode); defaults to getTools/tools. */
  getProviderWireTools?: () => AgentTool<any>[] | undefined;
  /** PromptPlan cachePlan boundaries for systemPrompt (E2.4); forwarded to the stream transport. */
  promptCacheBoundaries?: LLMSystemPromptCacheBoundaries;
};

/**
 * The scheduled loop's config extends pi-agent-core's AgentLoopConfig with an
 * optional re-enqueue hook. When a live user turn start-drains the follow-up
 * queue (psfn-framework-8l9c) it destructively pulls every queued item; genuine
 * EXTERNAL user follow-ups are held back for the end-of-loop drain. If the run
 * exits early (first assistant step returns stopReason 'error'/'aborted', or a
 * throw/abort) before that drain, those held follow-ups must be returned to the
 * agent's follow-up queue so a journaled user follow-up is never dropped from
 * processing. The host wires this to `agent.followUp`.
 */
export type ScheduledAgentLoopConfig = AgentLoopConfig & {
  requeueFollowUpMessages?: (messages: AgentMessage[]) => void | Promise<void>;
};

export function agentLoopWithScheduler(
  prompts: AgentMessage[],
  context: LiveToolAgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal,
  streamFn: SubstrateStreamFn | undefined,
  schedulerOptions: ToolCallSchedulerOptions,
  continuationFuse = new ParentTurnContinuationFuse(),
) {
  const stream = createAgentStream();
  void (async () => {
    const newMessages = [...prompts];
    try {
      const currentContext: LiveToolAgentContext = {
        ...context,
        messages: [...context.messages, ...prompts],
      };
      stream.push({ type: 'agent_start' });
      stream.push({ type: 'turn_start' });
      for (const prompt of prompts) {
        stream.push({ type: 'message_start', message: prompt });
        stream.push({ type: 'message_end', message: prompt });
      }
      await runLoop(
        currentContext,
        newMessages,
        config,
        signal,
        stream,
        streamFn,
        schedulerOptions,
        continuationFuse,
        // Drain queued follow-ups (intention whispers with wake_conditions
        // [next_user_turn]) at the START of a live user turn so they shape the
        // FIRST reply as pre-reply context, instead of injecting AFTER it as a
        // continuation step (psfn-framework-8l9c).
        true,
      );
    } catch (error) {
      terminateStreamWithError(stream, newMessages, error);
    }
  })();
  return stream;
}

export function agentLoopContinueWithScheduler(
  context: LiveToolAgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal,
  streamFn: SubstrateStreamFn | undefined,
  schedulerOptions: ToolCallSchedulerOptions,
  continuationFuse = new ParentTurnContinuationFuse(),
) {
  if (context.messages.length === 0) {
    throw new Error('Cannot continue: no messages in context');
  }
  if (context.messages[context.messages.length - 1]?.role === 'assistant') {
    throw new Error('Cannot continue from message role: assistant');
  }
  const stream = createAgentStream();
  void (async () => {
    const newMessages: AgentMessage[] = [];
    try {
      const currentContext: LiveToolAgentContext = { ...context };
      stream.push({ type: 'agent_start' });
      stream.push({ type: 'turn_start' });
      await runLoop(
        currentContext,
        newMessages,
        config,
        signal,
        stream,
        streamFn,
        schedulerOptions,
        continuationFuse,
        // Continuation runs (deferred-tool-handoff) are internal, not a fresh
        // user turn: keep the existing end-of-loop follow-up drain so mid-run
        // arrivals still take the ay73 user-facing boundary unchanged and mdxu
        // dedupe behavior is byte-equivalent.
        false,
      );
    } catch (error) {
      terminateStreamWithError(stream, newMessages, error);
    }
  })();
  return stream;
}

function createAgentStream() {
  return new EventStream<ScheduledAgentEvent, AgentMessage[]>(
    (event) => event.type === 'agent_end',
    (event) => (event.type === 'agent_end' ? event.messages : []),
  );
}

/**
 * Internal follow-up notes (intention whispers, system notes, task reports) are
 * enqueued as role 'custom'; genuine external follow-ups are role 'user'. Only
 * the internal notes are eligible for the pre-reply start drain — external user
 * follow-ups keep their end-of-loop continuation semantics (psfn-framework-8l9c).
 */
function isInternalFollowUpMessage(message: AgentMessage): boolean {
  return (message as { role?: unknown }).role === 'custom';
}

export function isIntentionalNoReplyResult(result: ToolResultMessage): boolean {
  return result.toolName === RESPONSE_CONTROL_TOOL_NAME
    && result.isError !== true
    && isRecord(result.details)
    && result.details.noReply === true;
}

/**
 * Words that came with nothing but movements of her body. A movement brings back nothing that needs another step, and
 * her tool tells her so. One that was refused does: she then learns why.
 */
function isAnswerWithMovements(message: AssistantMessage, toolResults: readonly ToolResultMessage[]): boolean {
  return toolResults.every(result => result.toolName === EMBODY_TOOL_NAME && result.isError !== true)
    && message.content.some(content => content.type === 'text' && /[\p{L}\p{N}]/u.test(content.text));
}

async function runLoop(
  currentContext: LiveToolAgentContext,
  newMessages: AgentMessage[],
  config: ScheduledAgentLoopConfig,
  signal: AbortSignal,
  stream: ReturnType<typeof createAgentStream>,
  streamFn: SubstrateStreamFn | undefined,
  schedulerOptions: ToolCallSchedulerOptions,
  continuationFuse: ParentTurnContinuationFuse,
  drainQueuedFollowUpsAtStart: boolean,
) {
  let firstTurn = true;
  let checkInMessageSent = false;
  let userFacingBoundaryMarked = false;
  const toolExecutionGuard = createToolCallExecutionGuard();

  // Drain already-queued follow-ups BEFORE the first assistant step so
  // pre-existing INTERNAL notes (intention whispers / system notes, role
  // 'custom') become pre-reply context and shape the first reply
  // (psfn-framework-8l9c). They are NOT boundary-marked: the reply they shape is
  // the outward reply, authored once with the note visible, so a post-reply
  // no_reply can never clobber it. Genuine EXTERNAL user follow-ups that were
  // also queued are held back and processed through the existing end-of-loop
  // drain so their continuation + ay73 boundary semantics are unchanged.
  // `getFollowUpMessages` is destructive (it drains the agent's follow-up
  // queue), so held-back items must be re-enqueued on any early exit (see the
  // `finally` below) or a journaled user follow-up would be silently dropped.
  let heldExternalFollowUps: AgentMessage[] = [];
  try {
    let startupInternalFollowUps: AgentMessage[] = [];
    if (drainQueuedFollowUpsAtStart) {
      const queued = (await config.getFollowUpMessages?.()) || [];
      startupInternalFollowUps = queued.filter(isInternalFollowUpMessage);
      heldExternalFollowUps = queued.filter(message => !isInternalFollowUpMessage(message));
    }
    const startupSteering = (await config.getSteeringMessages?.()) || [];
    let pendingMessages = [...startupInternalFollowUps, ...startupSteering];

    for (;;) {
      let hasMoreToolCalls = false;
      let steeringAfterTools: AgentMessage[] | null = null;

      do {
        if (!firstTurn) {
          stream.push({ type: 'turn_start' });
        } else {
          firstTurn = false;
        }

        if (pendingMessages.length > 0) {
          for (const message of pendingMessages) {
            stream.push({ type: 'message_start', message });
            stream.push({ type: 'message_end', message });
            currentContext.messages.push(message);
            newMessages.push(message);
          }
          pendingMessages = [];
        }

        const assistantStepCount = continuationFuse.enterPrompt();
        if (!checkInMessageSent && assistantStepCount === AGENT_LOOP_ASSISTANT_STEP_CHECK_IN_AT) {
          const message = buildLoopCheckInMessage(assistantStepCount);
          currentContext.messages.push(message);
          newMessages.push(message);
          stream.push({ type: 'message_start', message });
          stream.push({ type: 'message_end', message });
          checkInMessageSent = true;
        }

        const message = await streamAssistantResponse(currentContext, config, signal, stream, streamFn);
        newMessages.push(message);
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          stream.push({ type: 'turn_end', message, toolResults: [] });
          stream.push({ type: 'agent_end', messages: newMessages });
          stream.end(newMessages);
          // `return` runs the `finally` below, re-enqueueing any held external
          // follow-ups so this early exit never drops a journaled user message.
          return;
        }

        const toolCalls = message.content.filter((content): content is ToolCall => content.type === 'toolCall');
        hasMoreToolCalls = toolCalls.length > 0;
        const toolResults: ToolResultMessage[] = [];
        if (hasMoreToolCalls) {
          const toolExecution = await executeToolCallsWithScheduler(
            () => resolveCurrentTools(currentContext),
            message,
            config.getSteeringMessages,
            { signal, stream },
            {
              ...schedulerOptions,
              guard: toolExecutionGuard,
            },
          );
          toolResults.push(...toolExecution.toolResults);
          steeringAfterTools = toolExecution.steeringMessages ?? null;
          for (const result of toolResults) {
            currentContext.messages.push(result);
            newMessages.push(result);
          }
        }
        stream.push({ type: 'turn_end', message, toolResults });

        // response_control(no_reply) is itself the terminal response. Asking
        // the model for another assistant step after the tool succeeds either
        // manufactures text (which demotes the no-reply) or requires an invalid
        // empty provider response. End the run here and let turn execution
        // persist/finalize the already-recorded structured no-reply decision.
        // The outer finally requeues any held external follow-up so silence on
        // this turn never drops a separately journaled user message.
        if (toolResults.some(isIntentionalNoReplyResult)) {
          stream.push({ type: 'agent_end', messages: newMessages });
          stream.end(newMessages);
          return;
        }

        if (isAnswerWithMovements(message, toolResults)) hasMoreToolCalls = false;

        if (steeringAfterTools && steeringAfterTools.length > 0) {
          pendingMessages = steeringAfterTools;
          steeringAfterTools = null;
        } else {
          pendingMessages = (await config.getSteeringMessages?.()) || [];
        }
      } while (hasMoreToolCalls || pendingMessages.length > 0);

      const freshFollowUps = (await config.getFollowUpMessages?.()) || [];
      // External user follow-ups held back from the start drain are processed
      // here exactly like mid-run arrivals, preserving their continuation +
      // ay73 boundary semantics; internal notes were already consumed as
      // pre-reply context. Consuming them here clears the held set so the
      // `finally` does not re-enqueue an already-delivered item.
      const followUpMessages = heldExternalFollowUps.length > 0
        ? [...heldExternalFollowUps, ...freshFollowUps]
        : freshFollowUps;
      heldExternalFollowUps = [];
      if (followUpMessages.length > 0) {
        // Queued follow-ups are internal runtime notes (intention whispers,
        // system notes) — draining them extends this run past the user-facing
        // exchange. Mark the boundary once so downstream response extraction
        // and no-reply scoping treat everything after it as internal
        // continuation, never as the outward reply (psfn-framework-ay73).
        // A batch containing a genuine user message stays user-facing.
        const containsUserMessage = followUpMessages.some(
          message => (message as { role?: unknown }).role === 'user',
        );
        if (!userFacingBoundaryMarked && !containsUserMessage) {
          userFacingBoundaryMarked = true;
          stream.push({ type: 'user_facing_boundary' });
        }
        pendingMessages = followUpMessages;
        continue;
      }
      break;
    }

    stream.push({ type: 'agent_end', messages: newMessages });
    stream.end(newMessages);
  } finally {
    // Any exit that leaves external follow-ups undelivered — the assistant
    // step returning stopReason 'error'/'aborted', or a throw/abort out of the
    // loop — must return them to the agent's follow-up queue. They were drained
    // (removed) at run start and journaled at enqueue, so without this a held
    // user follow-up would be dropped from all future processing
    // (psfn-framework-8l9c). The normal end-of-loop drain clears the held set,
    // so a fully processed run re-enqueues nothing.
    if (heldExternalFollowUps.length > 0) {
      const toRequeue = heldExternalFollowUps;
      heldExternalFollowUps = [];
      await config.requeueFollowUpMessages?.(toRequeue);
    }
  }
}

const LOOP_CHECK_IN = '[SYSTEM: Long-Horizon Check-In]';

/** A note that only pauses a long run. What she said before it is still part of her reply. */
export function isLoopCheckInMessage(message: unknown): boolean {
  return isRecord(message)
    && message.role === 'custom'
    && typeof message.content === 'string'
    && message.content.startsWith(LOOP_CHECK_IN);
}

function buildLoopCheckInMessage(stepCount: number): SystemNoteMessage {
  return {
    role: 'custom',
    type: 'systemNote',
    messageClass: MESSAGE_CLASSES.systemNote,
    content: `${LOOP_CHECK_IN} You have used ${stepCount} assistant steps in this turn. `
      + 'Pause before the next tool call: state the current goal, what has been proven, what remains uncertain, '
      + 'and whether to continue inline, delegate to an automaton/shard, create or claim a bead, or stop with partial findings. '
      + 'Do not repeat failed tool calls; continue only when the next step directly advances the goal and fits the charge budget.',
    timestamp: Date.now(),
  };
}

async function streamAssistantResponse(
  context: LiveToolAgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal,
  stream: ReturnType<typeof createAgentStream>,
  streamFn: SubstrateStreamFn | undefined,
): Promise<AssistantMessage> {
  if (!streamFn) {
    throw new Error('Scheduled agent loop requires an explicit streamFn; direct provider fallback is disabled.');
  }
  let messages = context.messages;
  if (config.transformContext) {
    messages = await config.transformContext(messages, signal);
  }
  const llmMessages = await config.convertToLlm(messages);
  const llmContext = {
    systemPrompt: context.systemPrompt,
    messages: llmMessages,
    tools: resolveProviderWireTools(context),
    ...(context.promptCacheBoundaries ? { promptCacheBoundaries: context.promptCacheBoundaries } : {}),
  };

  const response = await streamFn(config.model, llmContext, {
    ...config,
    signal,
  });

  let partialMessage: AssistantMessage | null = null;
  let addedPartial = false;
  try {
    for await (const event of response) {
      switch (event.type) {
        case 'start':
          partialMessage = event.partial;
          context.messages.push(partialMessage);
          addedPartial = true;
          stream.push({ type: 'message_start', message: { ...partialMessage } });
          break;
        case 'text_start':
        case 'text_delta':
        case 'text_end':
        case 'thinking_start':
        case 'thinking_delta':
        case 'thinking_end':
        case 'toolcall_start':
        case 'toolcall_delta':
        case 'toolcall_end':
          if (partialMessage) {
            partialMessage = event.partial;
            context.messages[context.messages.length - 1] = partialMessage;
            stream.push({
              type: 'message_update',
              assistantMessageEvent: event,
              message: { ...partialMessage },
            });
          }
          break;
        case 'done':
        case 'error': {
          const finalMessage = await resolveStreamResult(response, {
            terminalEvent: event,
            partialMessage,
          });
          if (addedPartial) {
            context.messages[context.messages.length - 1] = finalMessage;
          } else {
            context.messages.push(finalMessage);
          }
          if (!addedPartial) {
            stream.push({ type: 'message_start', message: { ...finalMessage } });
          }
          stream.push({ type: 'message_end', message: finalMessage });
          return finalMessage;
        }
        default:
          break;
      }
    }
  } catch (error) {
    if (addedPartial) {
      context.messages.pop();
    }
    throw error;
  }
  return resolveStreamResult(response, { partialMessage });
}

function resolveCurrentTools(context: LiveToolAgentContext): AgentTool<any>[] | undefined {
  return context.getTools?.() ?? context.tools;
}

function resolveProviderWireTools(context: LiveToolAgentContext): AgentTool<any>[] | undefined {
  return context.getProviderWireTools?.() ?? resolveCurrentTools(context);
}

function terminateStreamWithError(
  stream: ReturnType<typeof createAgentStream>,
  messages: AgentMessage[],
  error: unknown,
): void {
  const err = error instanceof Error ? error : new Error(String(error));
  stream.push({
    type: 'agent_error',
    error: err,
    messages,
  } satisfies AgentLoopErrorEvent);
  stream.push({ type: 'agent_end', messages });
  stream.end(messages);
}

type StreamResolutionContext = {
  terminalEvent?: unknown;
  partialMessage?: AssistantMessage | null;
};

function isAssistantMessage(candidate: unknown): candidate is AssistantMessage {
  return candidate !== null
    && typeof candidate === 'object'
    && (candidate as { role?: unknown }).role === 'assistant'
    && Array.isArray((candidate as { content?: unknown }).content);
}

function resolveEventAssistantMessage(event: unknown): AssistantMessage | undefined {
  if (event === null || typeof event !== 'object') {
    return undefined;
  }
  const terminalEvent = event as { message?: unknown; error?: unknown; partial?: unknown };
  if (isAssistantMessage(terminalEvent.message)) {
    return terminalEvent.message;
  }
  if (isAssistantMessage(terminalEvent.error)) {
    return terminalEvent.error;
  }
  if (isAssistantMessage(terminalEvent.partial)) {
    return terminalEvent.partial;
  }
  return undefined;
}

export async function resolveStreamResult(
  response: { result?: unknown },
  resolutionContext: StreamResolutionContext = {},
): Promise<AssistantMessage> {
  const resultValue = response.result;
  if (typeof resultValue === 'function') {
    const resolved = await resultValue.call(response);
    if (isAssistantMessage(resolved)) {
      return resolved;
    }
  }
  if (resultValue !== undefined) {
    const resolved = await resultValue;
    if (isAssistantMessage(resolved)) {
      return resolved;
    }
  }
  const eventMessage = resolveEventAssistantMessage(resolutionContext.terminalEvent);
  if (eventMessage) {
    return eventMessage;
  }
  if (isAssistantMessage(resolutionContext.partialMessage)) {
    return resolutionContext.partialMessage;
  }
  throw new Error('Stream response missing result payload');
}
