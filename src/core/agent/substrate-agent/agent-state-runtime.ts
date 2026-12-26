import type { AssistantMessage, TextContent } from '@earendil-works/pi-ai';
import { resolveChatContextWindow } from '../../../shared/context-budget.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { isLoopCheckInMessage } from '../scheduled-agent-loop.js';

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

export function extractResponseText(input: {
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

/**
 * Everything she wrote in this reply: the latest message and, before it, each
 * one whose tool results it goes on from. A page shows and speaks her words
 * while she writes them, so what she says before a gesture is part of what she
 * said. A message that was corrected is not: its correction comes from a note,
 * and a notice of the runtime follows it directly. `shown` tells what of a
 * message a reader has seen, for a reply that breaks off.
 */
export function extractWholeReplyText(input: {
  messages: readonly unknown[];
  upperBoundExclusive?: number;
  logger: AgentStateRuntimeLogger;
  shown?: (text: string) => string;
}): string {
  const messages = input.messages as readonly { role: string }[];
  const latest = getLatestAssistantMessage(messages, input.upperBoundExclusive);
  const parts = [extractResponseText({ assistantMessage: latest, logger: input.logger })];
  const isOnTheWay = (message: { role: string } | undefined): boolean => (
    message?.role === 'toolResult' || isLoopCheckInMessage(message)
  );
  let index = latest ? messages.lastIndexOf(latest) - 1 : -1;
  while (isOnTheWay(messages[index])) {
    while (isOnTheWay(messages[index])) index -= 1;
    const earlier = messages[index];
    if (earlier?.role !== 'assistant') break;
    parts.unshift((earlier as AssistantMessage).content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join(''));
    index -= 1;
  }
  const { shown = part => part } = input;
  return parts.map(shown).filter(part => part.trim().length > 0).join('\n\n');
}
