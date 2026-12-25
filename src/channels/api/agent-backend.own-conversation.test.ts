import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionEntry } from '../../core/session/types.js';
import {
  conversationOf,
  createTwoChannelWorld,
  MIRROR_NOTES,
  ROBIN_ON_DISCORD,
  ROBIN_SIGNED_IN,
  ROBINS_MESSAGES,
  ROBINS_THREAD,
  type TwoChannelWorld,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

let world: TwoChannelWorld;

afterEach(() => {
  vi.useRealTimers();
  world.dispose();
});

function line(entry: SessionEntry): Record<string, unknown> {
  const { role, authorId, content, channelVisibility, channelId } = entry;
  return { role, ...(authorId ? { authorId } : {}), content, channelVisibility, channelId };
}

describe('what a person\'s two channels store', () => {
  it('keeps every line of the app in the person\'s thread, by the person and private', async () => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    await world.onDiscord('morning');

    await world.inTheApp('conversation.interact', { content: 'typed text' });
    await world.inTheApp('conversation.audio', { transcript: 'a spoken sentence' });
    await world.inTheApp('conversation.touch', { kind: 'hug', region: 'body', count: 1, durationMs: 200 });
    await world.inTheApp('conversation.interact', { content: 'look at this' }, {
      page: { heard: true, seen: true, views: [{ source: 'desktop', jpegBase64: '/9j/AAAA' }] },
    });
    world.replyWith({ content: 'Watch.', toolCall: { name: 'embody', arguments: { gesture: 'wave' } } });
    await world.inTheApp('conversation.interact', { content: 'wave at me' });

    const heard = Promise.withResolvers<void>();
    const stop = new AbortController();
    world.replyWith({
      content: (async function* () {
        yield 'I was about to ';
        heard.resolve();
        await new Promise(() => undefined);
      })(),
    });
    const stopped = world.inTheApp('conversation.interact', { content: 'tell me a story' }, { signal: stop.signal });
    await heard.promise;
    stop.abort();
    await expect(stopped).rejects.toThrow('was cancelled');
    await world.harness.agent.waitForIdle();
    await world.onDiscord('still there?');

    const inThread = { channelVisibility: 'private', channelId: ROBINS_THREAD };
    const said = { role: 'user', authorId: ROBIN_SIGNED_IN, ...inThread };
    const answered = { role: 'assistant', ...inThread };
    const mirrored = { role: 'system', authorId: 'session-mirror', ...inThread };
    expect(world.stored(ROBINS_THREAD).map(line)).toEqual([
      { ...said, content: 'typed text' },
      { ...answered, content: 'I hear you.' },
      { ...said, content: 'a spoken sentence' },
      { ...answered, content: 'I hear you.' },
      { ...said, content: '[Authenticated device touch: kind=hug, region=body, count=1, durationMs=200]' },
      { ...answered, content: 'I hear you.' },
      { ...said, content: 'look at this' },
      { ...answered, content: 'I hear you.' },
      { ...said, content: 'wave at me' },
      { role: 'tool', authorId: 'tool:embody', content: expect.stringContaining('gesture wave'), ...inThread },
      { ...answered, content: 'Watch.' },
      { ...said, content: 'tell me a story' },
      { ...mirrored, content: expect.stringContaining('still there?') },
      { ...mirrored, content: expect.stringContaining('I hear you.') },
    ]);
  });

  it('keeps private Discord messages in their channel, by the Discord account and private', async () => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    await world.onDiscord('morning');
    await world.inTheApp('conversation.interact', { content: 'typed text' });
    await world.onDiscord('and later');

    const inMessages = { channelVisibility: 'private', channelId: ROBINS_MESSAGES };
    const said = { role: 'user', authorId: ROBIN_ON_DISCORD, ...inMessages };
    const answered = { role: 'assistant', content: 'I hear you.', ...inMessages };
    const mirrored = { role: 'system', authorId: 'session-mirror', ...inMessages };
    expect(world.stored(ROBINS_MESSAGES).map(line)).toEqual([
      { ...said, content: 'morning' },
      answered,
      { ...mirrored, content: expect.stringContaining('typed text') },
      { ...mirrored, content: expect.stringContaining('I hear you.') },
      { ...said, content: 'and later' },
      answered,
    ]);
  });

  it('keeps what is said with the installation\'s key on the Presence page out of the person\'s thread', async () => {
    world = await createTwoChannelWorld();
    await world.inTheApp('conversation.interact', { content: 'typed text' });
    await world.byOperatorKey('from the garden');

    expect(world.stored(ROBINS_THREAD).map(entry => entry.content)).toEqual(['typed text', 'I hear you.']);
    const others = world.harness.sessionStore.listChannels().filter(channel => channel.channelId !== ROBINS_THREAD);
    expect(others.map(channel => world.stored(channel.channelId).map(line))).toEqual([[
      expect.objectContaining({ role: 'user', content: 'from the garden', authorId: expect.stringMatching(/^api-key-/) }),
      expect.objectContaining({ role: 'assistant', content: 'I hear you.' }),
    ]]);
  });
});

describe('the app and the private messages of one person', () => {
  async function bondDiscord(): Promise<void> {
    await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);
  }

  it.each([
    { trust: undefined, name: 'the owner' },
    { trust: 'trusted' as const, name: 'a trusted person' },
  ])('are one conversation in order of time for $name', async ({ trust }) => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES, ...(trust ? { trust } : {}) });
    await bondDiscord();

    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', '[via Discord] the kettle is on'],
      ['assistant', 'I hear you.'],
      ['user', 'I am in the app now'],
    ]);

    await world.inTheApp('conversation.audio', { transcript: 'a spoken sentence' });
    await world.onDiscord('back on my phone');
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', 'the kettle is on'],
      ['assistant', 'I hear you.'],
      ['user', '[via the app] I am in the app now'],
      ['assistant', 'I hear you.'],
      ['user', '[via the app] a spoken sentence'],
      ['assistant', 'I hear you.'],
      ['user', 'back on my phone'],
    ]);
  });

  it('are one conversation also in how long ago somebody spoke', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') });
    world = await createTwoChannelWorld();
    await bondDiscord();
    const { agent, sessionManager } = world.harness;
    sessionManager.configureActiveTemporalFrame({ enabled: true, minIdleMs: 60 * 60_000 });
    agent.promptComposer = fromPartial({
      composeSplit: () => ({
        staticPrefix: 'You are a test companion.',
        dynamicSuffix: 'Somebody last spoke {{runtime_last_message_received_ago}}.',
        dynamicSections: [],
        staticHash: 'test',
      }),
    });

    await world.inTheApp('conversation.interact', { content: 'I am in the app' });
    vi.setSystemTime(Date.parse('2026-12-04T12:00:00Z'));
    await world.onDiscord('three days later on Discord');
    vi.setSystemTime(Date.parse('2026-12-04T12:01:00Z'));
    await world.inTheApp('conversation.interact', { content: 'and in the app again' });

    const prompt = JSON.stringify(world.wire.at(-1)!.messages);
    expect(prompt).toContain('Somebody last spoke 1 minute ago.');
    expect(prompt).not.toContain('temporal_frame_update');
  });
});
