import { describe, expect, it } from 'vitest';
import { extractWholeReply, getLatestAssistantMessage, resolveContextWindow } from './agent-state-runtime.js';
import { joinReplyParts } from './reply-parts.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';

function makeConfig(overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  return {
    modelRoster: {
      chat: {
        model: 'chat-model',
        provider: 'openrouter',
        maxTokens: 4096,
        contextWindow: 16_384,
      },
    },
    defaultContextWindow: 16_384,
    ...overrides,
  } as unknown as SubstrateConfig;
}

describe('resolveContextWindow', () => {
  it('prefers the configured chat slot context window', () => {
    expect(resolveContextWindow(makeConfig(), undefined)).toBe(16_384);
  });

  it('is that of the model the companion chose for chat', () => {
    expect(resolveContextWindow(makeConfig({
      modelPurposeSelection: { chat: 'own' },
      modelCatalog: { own: { model: 'own-model', provider: 'openrouter', defaults: { contextWindow: 64_000 } } },
    }), undefined)).toBe(64_000);
  });

  it('uses the runtime model context window when config is missing', () => {
    expect(resolveContextWindow(
      makeConfig({
        modelRoster: { chat: { model: 'chat-model', provider: 'openrouter', maxTokens: 4096 } },
        defaultContextWindow: 0,
      }),
      { contextWindow: 32_768 },
    )).toBe(32_768);
  });

  it('fails closed when no positive context window is available', () => {
    expect(() => resolveContextWindow(
      makeConfig({
        modelRoster: { chat: { model: 'chat-model', provider: 'openrouter', maxTokens: 4096 } },
        defaultContextWindow: 0,
      }),
      undefined,
    )).toThrow('No positive context window is configured for the active chat model.');
  });
});

describe('getLatestAssistantMessage', () => {
  const assistant = (text: string) => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  });
  const messages = [
    { role: 'user', content: 'hello' },
    assistant('user-facing reply'),
    { role: 'custom', type: 'internalWhisper', content: 'note to self' },
    assistant('internal continuation'),
  ];

  it('returns the last assistant message when unbounded', () => {
    expect(getLatestAssistantMessage(messages)?.content)
      .toEqual([{ type: 'text', text: 'internal continuation' }]);
  });

  it('excludes assistant messages at or past the user-facing boundary', () => {
    expect(getLatestAssistantMessage(messages, 2)?.content)
      .toEqual([{ type: 'text', text: 'user-facing reply' }]);
  });

  it('returns null when no assistant message exists before the boundary', () => {
    expect(getLatestAssistantMessage(messages, 1)).toBeNull();
  });

  it('ignores invalid boundary values', () => {
    expect(getLatestAssistantMessage(messages, -1)?.content)
      .toEqual([{ type: 'text', text: 'internal continuation' }]);
    expect(getLatestAssistantMessage(messages, Number.NaN)?.content)
      .toEqual([{ type: 'text', text: 'internal continuation' }]);
    expect(getLatestAssistantMessage(messages, 99)?.content)
      .toEqual([{ type: 'text', text: 'internal continuation' }]);
  });
});

describe('extractWholeReply', () => {
  const user = { role: 'user', content: 'dance for me' };
  const result = { role: 'toolResult', content: [{ type: 'text', text: 'ok' }] };
  const wrote = (text: string, calls = 0) => ({
    role: 'assistant',
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      ...Array.from({ length: calls }, () => ({ type: 'toolCall', name: 'embody' })),
    ],
  });
  const replyIn = (messages: unknown[], upperBoundExclusive?: number) => joinReplyParts(extractWholeReply({
    messages, ...(upperBoundExclusive === undefined ? {} : { upperBoundExclusive }), logger: { warn: () => undefined },
  }));

  it('joins what she wrote before and after her tools, in this turn only', () => {
    expect(replyIn([
      user, wrote('An older reply.', 1), result, wrote('With its end.'),
      user, wrote('Watch me.', 2), result, result, wrote('', 1), result, wrote('There.'),
    ])).toBe('Watch me.\n\nThere.');
  });

  it('is what she said before her last gesture when she adds nothing', () => {
    expect(replyIn([user, wrote('Of course.', 1), result, wrote('')])).toBe('Of course.');
  });

  it('is what she said with a gesture when the turn ends there', () => {
    const whisper = { role: 'custom', type: 'internalWhisper', content: 'a reminder' };
    expect(replyIn([user, wrote('An older reply.', 1), result, user, wrote('Good morning!', 1), result])).toBe('Good morning!');
    expect(replyIn([user, wrote('Good morning!', 1), result, whisper, wrote('Noted.')], 3)).toBe('Good morning!');
  });

  it('leaves out a message that a note corrected or a notice replaced', () => {
    const note = { role: 'custom', type: 'systemNote', content: 'You wrote a tool call as text.' };
    expect(replyIn([user, wrote('embody(wave)'), note, wrote('', 1), result, wrote('There.')])).toBe('There.');
    expect(replyIn([user, wrote('embody(wave)'), wrote('That did not work.')])).toBe('That did not work.');
    expect(replyIn([user, wrote('Watch me.', 1), result, wrote('embody(wave)'), wrote('That did not work.')])).toBe('Watch me.\n\nThat did not work.');
  });

  it('goes on over the note that only pauses a long run', () => {
    const checkIn = { role: 'custom', type: 'systemNote', content: '[SYSTEM: Long-Horizon Check-In] You have used 18 assistant steps in this turn. ' };
    expect(replyIn([user, wrote('Let me look.', 1), result, wrote('', 1), result, checkIn, wrote('', 1), result, wrote('Found it.')]))
      .toBe('Let me look.\n\nFound it.');
    expect(replyIn([user, wrote('Let me look.', 1), result, checkIn, wrote('Found it.')])).toBe('Let me look.\n\nFound it.');
  });

  it('leaves out what a note corrected after a gesture had ended the reply', () => {
    const note = { role: 'custom', type: 'systemNote', content: 'You wrote about a picture and made none.' };
    expect(replyIn([user, wrote('Here is the picture!', 1), result, note, wrote('', 1), result, wrote('Now there is one.')])).toBe('Now there is one.');
  });

  it('ends where she turns to internal notes', () => {
    const whisper = { role: 'custom', type: 'internalWhisper', content: 'a reminder' };
    expect(replyIn([user, wrote('Watch me.', 1), result, wrote('There.'), whisper, wrote('Noted.')], 4))
      .toBe('Watch me.\n\nThere.');
  });

  it('is empty without a message of hers', () => {
    expect(replyIn([user])).toBe('');
  });
});
