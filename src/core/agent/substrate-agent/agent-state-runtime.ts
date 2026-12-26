import type { AssistantMessage, TextContent, ToolResultMessage } from '@earendil-works/pi-ai';
import { resolveChatContextWindow } from '../../../shared/context-budget.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type { SubstrateMessage } from '../../../shared/contracts/runtime.js';
import { isInternalSessionId } from '../../session/session-id.js';
import type { ReplyPart } from './reply-parts.js';
import { isIntentionalNoReplyResult, isLoopCheckInMessage } from '../scheduled-agent-loop.js';

interface AgentStateRuntimeLogger {
  warn(message: string, payload?: Record<string, unknown>): void;
}

export function deriveCharacterName(systemPrompt: string): string {
  const firstLine = systemPrompt.split('\n')[0]?.trim() ?? '';
  const match = firstLine.match(/^You are\s+(.+?)\.?$/i);
  const candidate = match?.[1]?.trim();
  return candidate && candidate.length > 0 ? candidate : 'Assistant';
}

export function resolveContextWindow(
  config: SubstrateConfig,
  runtimeModel: { contextWindow?: unknown } | undefined,
): number {
  const slotKey = config.modelPurposeSelection?.chat;
  const configWindow = slotKey
    ? resolveChatContextWindow(config, { turn: { modelSelection: { slotKey } } })
    : config.modelRoster.chat?.contextWindow ?? config.defaultContextWindow;
  if (configWindow > 0) return configWindow;
  const modelWindow = runtimeModel?.contextWindow;
  if (typeof modelWindow === 'number' && Number.isFinite(modelWindow) && modelWindow > 0) {
    return modelWindow;
  }
  throw new Error('No positive context window is configured for the active chat model.');
}

/**
 * Latest assistant message, optionally bounded to the user-facing portion of
 * the current run. `upperBoundExclusive` is the agent-state message index
 * where internal follow-up continuation began (userFacingBoundaryIndex);
 * assistant text authored past it is internal processing, never the outward
 * reply (psfn-framework-ay73).
 */
export function getLatestAssistantMessage(
  messages: readonly unknown[],
  upperBoundExclusive?: number,
): AssistantMessage | null {
  const bound = typeof upperBoundExclusive === 'number'
    && Number.isInteger(upperBoundExclusive)
    && upperBoundExclusive >= 0
    ? Math.min(upperBoundExclusive, messages.length)
    : messages.length;
  for (let i = bound - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if ((message as unknown as { role: string }).role === 'assistant') {
      return message as unknown as AssistantMessage;
    }
  }
  return null;
}

function extractResponseText(input: {
  assistantMessage: AssistantMessage | null;
  logger: AgentStateRuntimeLogger;
}): string {
  if (!input.assistantMessage) {
    input.logger.warn('No assistant message found in agent state after prompt');
    return '';
  }

  const content = input.assistantMessage.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textParts = content
      .filter((block): block is TextContent => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (!textParts) {
      const thinkingParts = content.filter((block) => block.type === 'thinking');
      if (thinkingParts.length) {
        input.logger.warn('Assistant produced thinking but no text content', {
          thinkingBlocks: thinkingParts.length,
          blockTypes: content.map((block) => block.type),
          stopReason: input.assistantMessage.stopReason,
          errorMessage: input.assistantMessage.errorMessage ?? null,
        });
      } else {
        input.logger.warn('Assistant message has no text content blocks', {
          blockTypes: content.map((block) => block.type),
          stopReason: input.assistantMessage.stopReason,
          errorMessage: input.assistantMessage.errorMessage ?? null,
        });
      }
    }
    return textParts;
  }

  input.logger.warn('No assistant message found in agent state after prompt');
  return '';
}

interface ReplyInput {
  messages: readonly unknown[];
  upperBoundExclusive?: number | undefined;
  logger: AgentStateRuntimeLogger;
}

/** Her last message as a part of the reply, if it has words. */
function lastPart(message: AssistantMessage | null, logger: AgentStateRuntimeLogger): ReplyPart[] {
  const text = extractResponseText({ assistantMessage: message, logger });
  return message && text.trim().length > 0 ? [{ text, message }] : [];
}

/**
 * Everything she wrote in this reply: the latest message and, before it, each
 * one whose tool results it goes on from. Whoever reads the stream has read all
 * of it, so what she says before a tool is part of what she said. A message
 * that was corrected is not: its correction comes from a note, and a notice of
 * the runtime, which follows it directly, takes the place of that message alone.
 */
export function extractWholeReply(input: ReplyInput): ReplyPart[] {
  const messages = input.messages as readonly { role: string }[];
  const latest = getLatestAssistantMessage(messages, input.upperBoundExclusive);
  const parts = lastPart(latest, input.logger);
  const isOnTheWay = (message: { role: string } | undefined): boolean => (
    message?.role === 'toolResult' || isLoopCheckInMessage(message)
  );
  let index = latest ? messages.lastIndexOf(latest) - 1 : -1;
  if (messages[index]?.role === 'assistant') index -= 1;
  while (isOnTheWay(messages[index])) {
    while (isOnTheWay(messages[index])) index -= 1;
    if (messages[index]?.role !== 'assistant') break;
    const message = messages[index] as AssistantMessage;
    parts.unshift({ message, text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') });
    index -= 1;
  }
  return parts.filter(({ text }) => text.trim().length > 0);
}

/**
 * The reply of a turn. Its parts, joined, are the one text that is sent, recorded
 * and put into the next prompt. A program reads the reply of a background run, as a plan in JSON or a
 * word for silence, so there it is her last message.
 */
export function extractReply(input: ReplyInput & {
  message: Pick<SubstrateMessage, 'channelId' | 'channelType' | 'routing'>;
}): ReplyPart[] {
  const { message, messages, upperBoundExclusive, logger } = input;
  const latest = getLatestAssistantMessage(messages, upperBoundExclusive);
  // Somebody chats with a shard in the app.
  if (isInternalSessionId(message.channelId) && message.channelType !== 'companion-ui') return lastPart(latest, logger);
  // She chose to say nothing, and only a page has shown what she wrote on the way.
  if (!message.routing?.companionUiPage && latest && messages.slice(messages.lastIndexOf(latest), upperBoundExclusive)
    .some(entry => isIntentionalNoReplyResult(entry as ToolResultMessage)) && lastPart(latest, logger).length === 0) return [];
  return extractWholeReply(input);
}
