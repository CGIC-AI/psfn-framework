import { describe, expect, it } from 'vitest';
import { createInitialHubStreamState, type HubStreamMessage } from './hub-stream.js';
import { hydrateThreadHistory } from './thread-history.js';

function message(
  id: string,
  content: string,
  role: HubStreamMessage['role'] = 'user',
  receivedAt = '2026-11-28T00:00:00.000Z',
): HubStreamMessage {
  return { id, role, content, live: false, final: true, sequence: 1, receivedAt };
}

function rows(state: { messages: HubStreamMessage[] }): string[] {
  return state.messages.map(({ role, content, reply }) => `${role}: ${content}${reply ? ` (${reply})` : ''}`);
}

describe('hydrateThreadHistory (jtr6e)', () => {
  const history = [
    { role: 'user' as const, content: 'durable question', createdAt: 1_800_000_000_000 },
    { role: 'assistant' as const, content: 'durable answer', createdAt: 1_800_000_000_005 },
  ];

  it('replaces the remembered prefix and keeps messages produced on this connection after it', () => {
    const state = {
      ...createInitialHubStreamState(),
      messages: [message('remembered:1:user', 'durable question'), message('live:7', 'sent after reload')],
    };
    expect(hydrateThreadHistory(state, history).messages.map(value => [value.id, value.content])).toEqual([
      ['history:1:user', 'durable question'],
      ['history:2:assistant', 'durable answer'],
      ['live:7', 'sent after reload'],
    ]);
  });

  it('leaves a selected shard thread untouched', () => {
    const state = { ...createInitialHubStreamState(), session: { activeShardId: 'shard-1' }, messages: [] };
    expect(hydrateThreadHistory(state, history)).toBe(state);
  });

  it('an empty authorized history clears remembered text the server no longer holds', () => {
    const state = {
      ...createInitialHubStreamState(),
      messages: [message('remembered:1:user', 'revoked turn'), message('remembered:2:assistant', 'its reply', 'assistant')],
    };
    expect(hydrateThreadHistory(state, []).messages).toEqual([]);
  });

  it('shows a message whose reply is still being written, and puts the reply under it', () => {
    const question = { role: 'user' as const, content: 'one more', createdAt: 1_800_000_000_100 };
    const pending = { ...question, pending: true as const };
    const waiting = hydrateThreadHistory({
      ...createInitialHubStreamState(),
      // The connection was lost before the reply came.
      messages: [
        message('remembered:1:user', 'durable question', 'user', '2027-01-15T08:00:00.000Z'),
        message('remembered:2:assistant', 'durable answer', 'assistant', '2027-01-15T08:00:00.005Z'),
        message('remembered:3:user', 'one more'),
      ],
    }, [...history, pending]);
    expect(rows(waiting)).toEqual([
      'user: durable question', 'assistant: durable answer', 'user: one more (pending)',
    ]);

    // The thread goes on while the reply is awaited; only that message is touched.
    const meanwhile = { ...waiting, messages: [...waiting.messages, message('live:9', 'and another')] };
    expect(hydrateThreadHistory(meanwhile, [...history, pending]).messages)
      .toEqual(meanwhile.messages);
    const answered = hydrateThreadHistory(meanwhile, [
      ...history,
      question,
      { role: 'assistant', content: 'here it is', createdAt: 1_800_000_000_900 },
      { role: 'user', content: 'and another', createdAt: 1_800_000_000_950, pending: true },
    ]);
    expect(rows(answered)).toEqual([
      'user: durable question', 'assistant: durable answer',
      'user: one more', 'assistant: here it is', 'user: and another',
    ]);
    expect(new Set(answered.messages.map(({ id }) => id)).size).toBe(5);
  });

  it('says that a message was not answered when its turn ended without a reply on record', () => {
    const waiting = hydrateThreadHistory(createInitialHubStreamState(), [
      ...history, { role: 'user', content: 'one more', createdAt: 1_800_000_000_100, pending: true },
    ]);
    expect(rows(hydrateThreadHistory(waiting, history))).toEqual([
      'user: durable question', 'assistant: durable answer', 'user: one more (missing)',
    ]);
  });

  it('keeps a message the companion never got and says that it was not answered', () => {
    const state = {
      ...createInitialHubStreamState(),
      messages: [
        message('remembered:1:user', 'durable question'),
        message('remembered:2:assistant', 'durable answer', 'assistant'),
        message('remembered:3:user', 'lost words'),
      ],
    };
    expect(rows(hydrateThreadHistory(state, history))).toEqual([
      'user: durable question', 'assistant: durable answer', 'user: lost words (missing)',
    ]);
    // A message it did get but chose not to answer is no loss.
    expect(rows(hydrateThreadHistory(state, [
      ...history, { role: 'user', content: 'lost words', createdAt: 1_800_000_000_100 },
    ]))).toEqual(['user: durable question', 'assistant: durable answer', 'user: lost words']);
  });

  it('knows two halves of a question again that reached her as one, between messages that were lost', () => {
    const state = {
      ...createInitialHubStreamState(),
      messages: [
        message('remembered:1:user', 'durable question'),
        message('remembered:2:assistant', 'durable answer', 'assistant'),
        message('remembered:3:user', 'Hello?'),
        message('remembered:4:user', 'And what about tomorrow?'),
        message('remembered:5:user', 'I mean in Berlin.'),
        message('remembered:6:user', 'I mean in Berlin.'),
      ],
    };
    expect(rows(hydrateThreadHistory(state, [
      ...history, { role: 'user', content: 'And what about tomorrow? I mean in Berlin.', createdAt: 1_800_000_000_100, pending: true },
    ])).slice(2)).toEqual([
      'user: And what about tomorrow? I mean in Berlin. (pending)', 'user: Hello? (missing)', 'user: I mean in Berlin. (missing)',
    ]);
  });

  it('does not take an earlier message with the same words for the lost one', () => {
    const state = {
      ...createInitialHubStreamState(),
      messages: [
        // Known from an earlier read, said on the lost connection, and said again.
        message('remembered:1:user', 'hi', 'user', '2027-01-15T08:00:00.000Z'),
        message('remembered:2:assistant', 'hello', 'assistant', '2027-01-15T08:00:00.005Z'),
        message('remembered:3:user', 'hi'),
        message('remembered:4:assistant', 'hello again', 'assistant'),
        message('remembered:5:user', 'hi'),
      ],
    };
    const said = [
      { role: 'user' as const, content: 'hi', createdAt: 1_800_000_000_000 },
      { role: 'assistant' as const, content: 'hello', createdAt: 1_800_000_000_005 },
      { role: 'user' as const, content: 'hi', createdAt: 1_800_000_000_100 },
      { role: 'assistant' as const, content: 'hello again', createdAt: 1_800_000_000_105 },
    ];
    expect(rows(hydrateThreadHistory(state, said)).slice(4)).toEqual(['user: hi (missing)']);
    expect(rows(hydrateThreadHistory(state, [
      ...said, { role: 'user', content: 'hi', createdAt: 1_800_000_000_200, pending: true },
    ])).slice(4)).toEqual(['user: hi (pending)']);
  });
});
