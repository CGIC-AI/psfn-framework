import type { AssistantMessage } from '@earendil-works/pi-ai';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import {
  extractReasoningContent,
  extractReasoningReplay,
  extractTextContent,
  toPiContext,
  toPiMessages,
  toPiTools,
} from './conversion.js';

describe('llm conversion helpers', () => {
  it('extracts text and reasoning blocks', () => {
    const blocks = [
      { type: 'text', text: 'hello' },
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: ' world' },
    ];

    expect(extractTextContent(blocks)).toBe('hello world');
    expect(extractReasoningContent(blocks)).toBe('hmm');
  });

  it('keeps every thinking block with its signature, its place and the model that was asked', () => {
    const produced = { api: 'anthropic-messages', provider: 'anthropic', model: 'claude-example' };
    expect(extractReasoningReplay(fromPartial<AssistantMessage>({
      ...produced,
      responseModel: 'claude-example-20260101',
      content: [
        { type: 'thinking', thinking: 'first', thinkingSignature: 'signed-1' },
        { type: 'thinking', thinking: '', thinkingSignature: 'signed-2', redacted: true },
        { type: 'text', text: 'Let me look.' },
        { type: 'text', text: ' Now.' },
        { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: {} },
        { type: 'thinking', thinking: 'unsigned' },
      ],
    }))).toEqual({
      ...produced,
      blocks: [
        { thinking: 'first', thinkingSignature: 'signed-1', contentIndex: 0 },
        { thinking: '', thinkingSignature: 'signed-2', redacted: true, contentIndex: 1 },
        { thinking: 'unsigned', contentIndex: 4 },
      ],
    });
    expect(extractReasoningReplay(fromPartial<AssistantMessage>({ ...produced, content: [{ type: 'text', text: 'hi' }] })))
      .toBeUndefined();
  });

  it('converts context to pi context with tools', () => {
    const context = toPiContext({
      systemPrompt: 'system',
      messages: [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
      ],
      tools: [
        {
          name: 'tool_a',
          description: 'Tool A',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });

    expect(context.systemPrompt).toBe('system');
    expect(context.messages).toHaveLength(2);
    expect(context.tools).toHaveLength(1);
    expect((fromAny(context.messages[0])).role).toBe('user');
    expect((fromAny(context.messages[1])).role).toBe('assistant');
  });

  it('toPiMessages keeps order and toPiTools maps schema fields', () => {
    const messages = toPiMessages([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
    ]);
    const tools = toPiTools([
      { name: 'x', description: 'desc', inputSchema: { type: 'object' } },
    ]);

    expect((fromAny(messages[0])).content).toBe('first');
    expect((fromAny(messages[1])).content[0].text).toBe('second');
    expect(tools[0].name).toBe('x');
    expect((fromAny(tools[0])).parameters).toEqual({ type: 'object' });
  });

  it('toPiMessages keeps a fixed timestamp across converted messages', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(4242);

    const messages = toPiMessages([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
    ]);

    expect((fromAny(messages[0])).timestamp).toBe(4242);
    expect((fromAny(messages[1])).timestamp).toBe(4242);
    expect(nowSpy).toHaveBeenCalledTimes(1);

    nowSpy.mockRestore();
  });

  it('moves system context into the pi system prompt instead of chat history', () => {
    const context = toPiContext({
      systemPrompt: 'system',
      messages: [
        { role: 'user', content: 'u1' },
        { role: 'system', content: '[SYSTEM: Scheduler] Keep tomorrow afternoon in view.' },
        { role: 'assistant', content: 'a1' },
      ],
    });

    expect(context.systemPrompt).toBe([
      'system',
      '<session_context>',
      '[SYSTEM: Scheduler] Keep tomorrow afternoon in view.',
      '</session_context>',
    ].join('\n\n'));
    expect(context.messages).toHaveLength(2);
    expect((fromAny(context.messages[0])).role).toBe('user');
    expect((fromAny(context.messages[1])).role).toBe('assistant');
  });
});
