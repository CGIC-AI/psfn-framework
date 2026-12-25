import type {
  AssistantMessage,
  Message,
  Tool as PiTool,
  Context as PiContext,
  TextContent as TextBlock,
  ThinkingContent as ThinkingBlock,
} from '@earendil-works/pi-ai';
import type { ContextMessage, LLMContext, LLMReasoningReplay, ToolSchema } from '../../shared/contracts/runtime.js';
import {
  contextMessagesToPiMessages,
  mergeSystemContextIntoSystemPrompt,
} from './message-conversion.js';

interface GenericBlock {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
}

function isTextBlock(block: unknown): block is TextBlock {
  if (!block || typeof block !== 'object') return false;
  const candidate = block as GenericBlock;
  return candidate.type === 'text' && typeof candidate.text === 'string';
}

function isThinkingBlock(block: unknown): block is ThinkingBlock {
  if (!block || typeof block !== 'object') return false;
  const candidate = block as GenericBlock;
  return candidate.type === 'thinking' && typeof candidate.thinking === 'string';
}

export function extractTextContent(blocks?: unknown[]): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  return blocks
    .filter(isTextBlock)
    .map(block => block.text)
    .join('');
}

export function extractReasoningContent(blocks?: unknown[]): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  return blocks
    .filter(isThinkingBlock)
    .map(block => block.thinking)
    .join('');
}

/** The thinking blocks of a finished response, or undefined when it has none. */
export function extractReasoningReplay(message: AssistantMessage): LLMReasoningReplay | undefined {
  const blocks: LLMReasoningReplay['blocks'] = [];
  let otherBlocks = 0;
  let sawText = false;
  for (const block of message.content) {
    if (block.type === 'thinking') {
      blocks.push({
        thinking: block.thinking,
        ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
        ...(block.redacted ? { redacted: true } : {}),
        contentIndex: blocks.length + otherBlocks,
      });
    } else if (block.type === 'toolCall') {
      otherBlocks += 1;
    } else if (!sawText && block.text.trim().length > 0) {
      sawText = true;
      otherBlocks += 1;
    }
  }
  if (blocks.length === 0) return undefined;
  // `model` is the id that was requested; pi keeps an id the provider echoes apart from it.
  return { api: message.api, provider: message.provider, model: message.model, blocks };
}

/**
 * A block as the input token estimate counts it. Depending on the provider a thinking block's signature
 * is a field name, the same thinking again as JSON, or an opaque stand-in for it, so the longer of the
 * two is counted and not both.
 */
export function withThinkingCountedOnce<T extends Message['content'][number]>(block: T) {
  if (typeof block === 'string' || block.type !== 'thinking' || !block.thinkingSignature) return block;
  const { thinking, thinkingSignature } = block;
  return { type: block.type, thinking: thinkingSignature.length > thinking.length ? thinkingSignature : thinking };
}

export function toPiTools(tools: ToolSchema[]): PiTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as PiTool['parameters'],
  }));
}

export function toPiMessages(messages: ContextMessage[]): Message[] {
  const now = Date.now();
  return contextMessagesToPiMessages(messages, () => now);
}

export function toPiContext(context: LLMContext): PiContext {
  return {
    systemPrompt: mergeSystemContextIntoSystemPrompt(context.systemPrompt, context.messages),
    messages: toPiMessages(context.messages),
    ...(context.tools?.length ? { tools: toPiTools(context.tools) } : {}),
  };
}
