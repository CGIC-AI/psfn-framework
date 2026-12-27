import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CogSecEventStore } from '../../core/cogsec/events.js';
import { CogSecForensicArchive } from '../../core/cogsec/forensic-archive.js';
import { createUserContinuityPort } from '../../core/session/cross-channel-continuity-port.js';
import type { SessionEntry } from '../../core/session/types.js';
import { resolveCogSecEventsPath, resolveCogSecForensicArchiveDir } from '../../persistence/layout.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import {
  resetRuntimeChannelEnvelopeLabels,
  setRuntimeChannelEnvelopeLabels,
} from '../../system/trust/runtime-channel-labels.js';
import { createSignedInPages } from './__tests__/signed-in-person.js';
import { readCompanionUiThreadHistory } from './companion-ui-thread-history.js';
import {
  COMPANION,
  conversationOf,
  createTwoChannelWorld,
  type DiscordMessageOptions,
  MIRROR_NOTES,
  ROBIN_ON_DISCORD,
  ROBIN_SIGNED_IN,
  ROBINS_MESSAGES,
  ROBINS_THREAD,
  type TwoChannelWorld,
  writeOldLine,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

const SAM = { authorId: '100000000000000005', authorName: 'Sam' };
const SAM_SIGNED_IN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
/** A server room; what is said in it is seen by everybody who was invited. */
const ROOM: DiscordMessageOptions = { channelId: '210000000000000003', guildId: '220000000000000001' };
const MIXED_ROOM: DiscordMessageOptions = { ...ROOM, channelId: '210000000000000004' };

/** Robin on a third platform: the number of the account is also the number of its private chat. */
const TELEGRAM = { userId: '500000005', privateChat: 'telegram:500000005', room: 'telegram:-100600000006' };

let world: TwoChannelWorld;

afterEach(() => {
  vi.useRealTimers();
  resetRuntimeChannelEnvelopeLabels();
  world.dispose();
});

function line(entry: SessionEntry): Record<string, unknown> {
  const { role, authorId, content, channelVisibility, channelId } = entry;
  return { role, ...(authorId ? { authorId } : {}), content, channelVisibility, channelId };
}

/** The owner has a line taken out of the conversation it was said in. */
async function redact(channelId: string, content: string): Promise<void> {
  const { sessionStore, dataDir } = world.harness;
  const messageIds = world.stored(channelId).filter(entry => entry.content === content).map(entry => entry.id);
  const eventStore = new CogSecEventStore(resolveCogSecEventsPath(dataDir));
  const { caseId } = eventStore.createEvent({
    caseId: 'cogsec_20261225T000000Z_line', type: 'content_poisoning', severity: 'high',
    sourceChannelId: channelId, safeAgentSummary: 'sealed',
  });
  await sessionStore.applyCogSecTombstones({
    channelId, caseId, eventStore, messageIds,
    forensicArchive: new CogSecForensicArchive(resolveCogSecForensicArchiveDir(dataDir)),
  });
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

  function transcript(...questions: string[]): Array<Record<string, unknown>> {
    return questions.flatMap(content => [
      { role: 'user', content, createdAt: expect.any(Number) },
      { role: 'assistant', content: 'I hear you.', createdAt: expect.any(Number) },
    ]);
  }

  it('reads the signed page and its bonded DMs together without rooms, keys or mirror notes', async () => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    await world.onDiscord('morning');
    await world.inTheApp('conversation.interact', { content: 'in the app' });
    await world.onDiscord('in a room', ROOM);
    const privateRoom = { ...ROOM, channelId: '210000000000000007' };
    setRuntimeChannelEnvelopeLabels({ [privateRoom.channelId]: { privacy: 'private' } });
    await world.onDiscord('alone in a private room', privateRoom);
    await world.byOperatorKey('by key');
    await world.onDiscord('evening');
    await world.harness.agent.waitForIdle();

    const history = () => world.inTheApp('conversation.history', {});
    await expect(history()).resolves.toEqual(transcript('in the app'));
    await bondDiscord();
    await expect(history()).resolves.toEqual(transcript('morning', 'in the app', 'evening'));
    await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, false);
    await expect(history()).resolves.toEqual(transcript('in the app'));
  });

  it('requires both exact identities and keeps guest and unavailable proofs in the app thread', async () => {
    world = await createTwoChannelWorld();
    await bondDiscord();
    await world.onDiscord('in the DM');
    await world.inTheApp('conversation.interact', { content: 'in the app' });
    await world.harness.agent.waitForIdle();
    const { sessionManager } = world.harness;
    const { attachment } = createSignedInPages(COMPANION);
    const signed = attachment(world.robin);
    const guest = {
      ...signed,
      actor: { ...signed.actor, operator: { ...signed.actor.operator, role: 'guest' as const } },
    };
    const reads = vi.spyOn(sessionManager, 'getSourceTurnRecordsInHistoryWindow');
    await expect(readCompanionUiThreadHistory(sessionManager, ROBINS_THREAD, [], {
      contacts: world.contacts, attachment: guest,
    })).resolves.toEqual(transcript('in the app'));
    await expect(readCompanionUiThreadHistory(sessionManager, ROBINS_THREAD, [], {
      contacts: { getById: () => { throw new Error('offline'); } }, attachment: signed,
    })).resolves.toEqual(transcript('in the app'));
    await expect(world.inTheApp('conversation.history', {}, {
      person: { ...world.robin, discordUserId: SAM.authorId },
    })).resolves.toEqual(transcript('in the app'));
    await world.contacts.setChannelBonding(world.robin.contactId, 'companion-ui', ROBIN_SIGNED_IN, false);
    await expect(world.inTheApp('conversation.history', {})).resolves.toEqual(transcript('in the app'));
    expect(reads).not.toHaveBeenCalledWith(ROBINS_MESSAGES);
  });

  it('withholds retired DM sessions and the whole DM if somebody else spoke there', async () => {
    world = await createTwoChannelWorld();
    await bondDiscord();
    await world.onDiscord('before reset');
    await world.inTheApp('conversation.interact', { content: 'on the phone' });
    world.harness.sessionManager.resetSourceChannelSession({ sourceChannelId: ROBINS_MESSAGES, reason: 'start again' });
    await world.onDiscord('current DM');
    await world.harness.agent.waitForIdle();
    await expect(world.inTheApp('conversation.history', {})).resolves.toEqual(transcript('on the phone', 'current DM'));

    await world.onDiscord('a different author', SAM);
    await world.harness.agent.waitForIdle();
    await expect(world.inTheApp('conversation.history', {})).resolves.toEqual(transcript('on the phone'));
  });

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

  it('tell her every line once, however many ways lead to it', async () => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    const { sessionManager, sessionStore } = world.harness;
    // As when both channels are listed in channels.json: each prompt has a block about the other channels.
    sessionManager.crossChannelContinuity = createUserContinuityPort(
      sessionManager.continuityStore, (...range) => sessionStore.getEntriesInRange(...range), () => true,
    );
    // Apart at first, so that each side keeps a mirror note of the other.
    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
    await world.onDiscord('back on my phone');
    await bondDiscord();
    await world.inTheApp('conversation.interact', { content: 'and here again' });
    await world.onDiscord('good night');

    for (const request of world.wire.slice(-2)) {
      const prompt = JSON.stringify(request.messages);
      expect(prompt).toContain('<cross_channel_continuity');
      expect(prompt).not.toContain('Mirror note');
      for (const said of ['the kettle is on', 'I am in the app now', 'back on my phone', 'and here again']) {
        expect(prompt.split(said), said).toHaveLength(2);
      }
    }
  });

  it.each([
    { saidIn: 'Discord', source: ROBINS_MESSAGES, line: 'the kettle is on', other: ROBINS_THREAD, next: 'back on my phone' },
    { saidIn: 'the app', source: ROBINS_THREAD, line: 'I am in the app now', other: ROBINS_MESSAGES, next: 'and here again' },
  ])('keep no copy of what was said in $saidIn and is redacted there later', async ({ source, line, other, next }) => {
    world = await createTwoChannelWorld();
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
    await world.onDiscord('back on my phone');
    await world.inTheApp('conversation.interact', { content: 'and here again' });
    await world.onDiscord('good night');
    const { agent, sessionStore } = world.harness;
    await agent.waitForIdle();
    const turnsOfTheOther = async (): Promise<string> => JSON.stringify(await sessionStore.getRecentTurnRecords(other, 20));
    expect(await turnsOfTheOther()).toContain(line);

    await redact(source, line);
    expect(await turnsOfTheOther()).not.toContain(line);
    expect(await turnsOfTheOther()).toContain(next);
  });

  it('stay one conversation however much is said in one of them', async () => {
    world = await createTwoChannelWorld();
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    for (let line = 1; line <= 25; line += 1) {
      await world.inTheApp('conversation.interact', { content: `line ${line}` });
    }
    expect(conversationOf(world.wire.at(-1))[0]).toEqual(['user', '[via Discord] the kettle is on']);
  });

  it('tell her also in the other one what she answered with a movement alone', async () => {
    world = await createTwoChannelWorld();
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    world.replyWith({ content: '', toolCall: { name: 'embody', arguments: { gesture: 'wave' } } });
    world.replyWith({ content: '', toolCall: { name: 'response_control', arguments: { action: 'no_reply' } } });
    await world.inTheApp('conversation.interact', { content: 'wave at me' });
    await world.onDiscord('back on my phone');
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', 'the kettle is on'],
      ['assistant', 'I hear you.'],
      ['user', '[via the app] wave at me\n[You answered this with a movement, without words.]'],
      ['user', 'back on my phone'],
    ]);
  });

  it('go back equally far when the message names a time', async () => {
    const morning = Date.parse('2026-12-01T06:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: morning });
    world = await createTwoChannelWorld();
    await bondDiscord();
    for (let line = 1; line <= 16; line += 1) {
      vi.setSystemTime(morning + line * 60_000);
      if (line % 2 === 0) await world.inTheApp('conversation.interact', { content: `line ${line}` });
      else await world.onDiscord(`line ${line}`);
    }
    const saidBefore = (): string[] => conversationOf(world.wire.at(-1))
      .flatMap(([role, text]) => (role === 'user' ? [text] : [])).slice(0, -1);

    vi.setSystemTime(morning + 9 * 60 * 60_000);
    await world.inTheApp('conversation.interact', { content: 'I ate five minutes ago.' });
    expect(saidBefore()).toEqual([
      '[via Discord] line 11', 'line 12', '[via Discord] line 13', 'line 14', '[via Discord] line 15', 'line 16',
    ]);
    await world.onDiscord('Or was it ten minutes ago?');
    expect(saidBefore()).toEqual([
      '[via the app] line 12', 'line 13', '[via the app] line 14', 'line 15', '[via the app] line 16',
      '[via the app] I ate five minutes ago.',
    ]);
  });

  it('stay one conversation beside her rooms, and no private line reaches one', async () => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    await bondDiscord();
    await world.onDiscord('alone in the room', ROOM);
    await world.onDiscord('hello Sam', MIXED_ROOM);
    await world.onDiscord('hello Robin', { ...MIXED_ROOM, ...SAM });
    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', '[via Discord] alone in the room'],
      ['assistant', 'I hear you.'],
      ['user', '[via Discord] the kettle is on'],
      ['assistant', 'I hear you.'],
      ['user', 'I am in the app now'],
    ]);

    await world.onDiscord('the room again', ROOM);
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', expect.stringMatching(/^Robin .*: alone in the room$/)],
      ['assistant', 'I hear you.'],
      ['user', expect.stringMatching(/^Robin .*: the room again$/)],
    ]);
    await world.onDiscord('and the other one', MIXED_ROOM);
    expect(JSON.stringify(world.wire.at(-1))).not.toMatch(/kettle|in the app now|alone in the room/);
  });

  it('add nothing to what a room is told about private talks', async () => {
    const privateRoom = { ...ROOM, channelId: '210000000000000007' };
    setRuntimeChannelEnvelopeLabels({ [privateRoom.channelId!]: { privacy: 'private' } });
    world = await createTwoChannelWorld();
    await world.onDiscord('hello Sam', privateRoom);
    await world.onDiscord('Robin has left', { ...privateRoom, ...SAM });
    for (let line = 1; line <= 21; line += 1) await world.onDiscord(`line ${line}`, ROOM);
    // Nobody but Sam spoke in private since, and nothing of Robin's is marked.
    expect(JSON.stringify(world.wire.at(-1))).not.toContain('last_direct_interaction_at');
  });

  it('show nothing of what the owner has reset', async () => {
    world = await createTwoChannelWorld();
    const { sessionManager } = world.harness;
    await bondDiscord();
    await world.onDiscord('before the reset');
    await world.inTheApp('conversation.interact', { content: 'in the app before the reset' });
    for (const sourceChannelId of [ROBINS_MESSAGES, ROBINS_THREAD]) {
      sessionManager.resetSourceChannelSession({ sourceChannelId, reason: 'a fresh start' });
    }

    await world.inTheApp('conversation.interact', { content: 'are you there?' });
    expect(conversationOf(world.wire.at(-1))).toEqual([['user', 'are you there?']]);
    await world.onDiscord('and here?');
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', '[via the app] are you there?'],
      ['assistant', 'I hear you.'],
      ['user', 'and here?'],
    ]);
  });

  it.each([
    { bonded: 'the app alone', others: [] },
    { bonded: 'both', others: [['user', '[via Discord] the kettle is on'], ['assistant', 'I hear you.']] },
  ])('tell her every line once also after several resets, with $bonded bonded', async ({ others }) => {
    world = await createTwoChannelWorld({ config: MIRROR_NOTES });
    if (others.length > 0) await bondDiscord();
    await world.onDiscord('the kettle is on');
    for (const line of ['line 1', 'line 2', 'line 3']) {
      world.harness.sessionManager.resetSourceChannelSession({ sourceChannelId: ROBINS_THREAD, reason: 'a fresh start' });
      await world.inTheApp('conversation.interact', { content: line });
    }
    await world.inTheApp('conversation.interact', { content: 'line 4' });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ...others, ['user', 'line 3'], ['assistant', 'I hear you.'], ['user', 'line 4'],
    ]);
  });

  it.each([
    { when: 'long ago', lineOfSam: '2026-10-01' },
    { when: 'just now', lineOfSam: undefined },
  ])('fall apart when somebody else wrote in one of them $when', async ({ lineOfSam }) => {
    const before = await createTwoChannelWorld();
    if (lineOfSam) {
      writeOldLine(before, lineOfSam, {
        channelId: ROBINS_MESSAGES, content: 'this is Sam', authorId: SAM.authorId, channelVisibility: 'private',
      });
    }
    world = await createTwoChannelWorld({ restartOf: before });
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    if (!lineOfSam) {
      await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
      expect(conversationOf(world.wire.at(-1))).toHaveLength(3);
      await world.onDiscord('this is Sam', SAM);
    }
    // More lines by Robin than the context would show do not make up for the one.
    for (let line = 1; line <= 45; line += 1) {
      world.harness.sessionManager.recordUserMessage(ROBINS_MESSAGES, `line ${line}`, ROBIN_ON_DISCORD, 'Robin', true);
    }

    await world.inTheApp('conversation.interact', { content: 'who was that?' });
    expect(JSON.stringify(world.wire.at(-1)!.messages)).not.toMatch(/this is Sam|kettle|line \d/);
  });

  it('stay one conversation with what the runtime itself said in them, long ago and today', async () => {
    const before = await createTwoChannelWorld();
    await before.onDiscord('morning');
    // Until the runtime's own messages were kept from it, they were stored with the role of a person.
    for (const [day, authorId] of [['2026-05-01', 'scheduler'], ['2026-05-02', 'system:intention']] as const) {
      writeOldLine(before, day, {
        channelId: ROBINS_MESSAGES, content: `a note by ${authorId}`, authorId, channelVisibility: 'private',
      });
    }
    world = await createTwoChannelWorld({ restartOf: before });
    await bondDiscord();
    world.replyWith({ content: 'Is there tea left?' });
    await world.harness.agent.handleMessage({
      id: 'scheduled-1', channelId: ROBINS_MESSAGES, channelType: 'discord', isDirectMessage: true,
      authorId: 'scheduler', authorName: 'Scheduler', content: 'time to ask about the tea', timestamp: new Date(),
    });
    const { sessionIds } = world.harness.sessionStore.getStoredConversation(ROBINS_MESSAGES);
    const roles = new Map(sessionIds.flatMap(id => world.stored(id)).map(({ content, role }) => [content, role]));
    expect(roles.get('a note by scheduler')).toBe('user');
    expect(roles.get('a note by system:intention')).toBe('user');
    expect(roles.get('time to ask about the tea')).toBe('system');

    await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', '[via Discord] morning'],
      ['assistant', 'I hear you.\nIs there tea left?'],
      ['user', 'I am in the app now'],
    ]);
  });

  it('stay apart for somebody who signs in with another account than the contact has', async () => {
    world = await createTwoChannelWorld();
    const person = { principalId: SAM_SIGNED_IN, discordUserId: SAM.authorId, contactId: world.robin.contactId };
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'this is Sam' }, { person });
    expect(conversationOf(world.wire.at(-1))).toEqual([['user', 'this is Sam']]);
  });

  it('do not join two sign-ins of one contact by themselves', async () => {
    world = await createTwoChannelWorld();
    const person = { ...world.robin, principalId: SAM_SIGNED_IN };
    await world.inTheApp('conversation.interact', { content: 'with one account' });
    await world.inTheApp('conversation.interact', { content: 'with the other' }, { person });
    // As after a merge of two contacts, which keeps the mark each sign-in has set.
    await world.contacts.setChannelBonding(world.robin.contactId, 'companion-ui', SAM_SIGNED_IN, true);
    await world.inTheApp('conversation.interact', { content: 'and again' }, { person });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', 'with the other'], ['assistant', 'I hear you.'], ['user', 'and again'],
    ]);
  });

  it('are no longer joined for a contact the owner has archived', async () => {
    world = await createTwoChannelWorld({ trust: 'trusted' });
    await bondDiscord();
    await world.inTheApp('conversation.interact', { content: 'I am in the app' });
    await world.onDiscord('the kettle is on');
    await world.contacts.archiveContact(world.robin.contactId);
    // The Discord account belongs to a new contact now.
    await world.onDiscord('hello, I am new here');
    await world.inTheApp('conversation.interact', { content: 'and still here' });
    expect(conversationOf(world.wire.at(-1))).toEqual([
      ['user', 'I am in the app'], ['assistant', 'I hear you.'], ['user', 'and still here'],
    ]);
  });

  /** The same world after Robin wrote one line on the third platform; that identity is bonded. */
  async function withLineOnTelegram(day: string, channelId: string, channelVisibility?: ChannelPrivacy): Promise<void> {
    const { contacts, robin } = world;
    writeOldLine(world, day, {
      channelId, content: 'from another messenger', authorId: TELEGRAM.userId,
      ...(channelVisibility ? { channelVisibility } : {}),
    });
    await contacts.linkChannelIdentity(robin.contactId, 'telegram', TELEGRAM.userId, { bonded: true });
    await contacts.recordChannelActivity(robin.contactId, 'telegram', channelId, channelVisibility);
    world = await createTwoChannelWorld({ restartOf: world });
  }

  it.each([
    { privacy: 'private' as const, shown: true },
    { privacy: undefined, shown: false },
  ])('leave out just the channel whose lines do not say how private they are: $privacy', async ({ privacy, shown }) => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000).toISOString().slice(0, 10);
    world = await createTwoChannelWorld();
    await withLineOnTelegram(yesterday, TELEGRAM.privateChat, privacy);
    await bondDiscord();
    await world.onDiscord('the kettle is on');
    await world.inTheApp('conversation.interact', { content: 'I am in the app' });

    const prompt = JSON.stringify(world.wire.at(-1)!.messages);
    expect(prompt).toContain('[via Discord] the kettle is on');
    expect(prompt.includes('[via telegram] from another messenger')).toBe(shown);
  });

  it('are as before when the other bonded identity has only been in rooms, long ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') });
    const promptsOf = async (onTelegram: boolean): Promise<string> => {
      world = await createTwoChannelWorld();
      if (onTelegram) await withLineOnTelegram('2026-10-01', TELEGRAM.room, 'invite_only');
      await world.onDiscord('the kettle is on');
      await world.inTheApp('conversation.interact', { content: 'I am in the app now' });
      await world.onDiscord('back on my phone');
      world.dispose();
      return JSON.stringify(world.wire);
    };
    expect(await promptsOf(true)).toBe(await promptsOf(false));
  });

  it.each(['the app', 'Discord'])('are one conversation also in how long ago somebody spoke, first in %s', async (first) => {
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

    const channels = [
      () => world.inTheApp('conversation.interact', { content: 'I am in the app' }),
      () => world.onDiscord('I am on Discord'),
    ];
    if (first === 'Discord') channels.reverse();
    await channels[0]!();
    vi.setSystemTime(Date.parse('2026-12-04T12:00:00Z'));
    await channels[1]!();
    vi.setSystemTime(Date.parse('2026-12-04T12:01:00Z'));
    await world.inTheApp('conversation.interact', { content: 'and in the app again' });

    const prompt = JSON.stringify(world.wire.at(-1)!.messages);
    expect(prompt).toContain('Somebody last spoke 1 minute ago.');
    expect(prompt).not.toContain('temporal_frame_update');
  });
});

describe('a private chat on the chat page of the Garden', () => {
  /** What the gateway hands on for a signed-in operator. */
  async function onTheChatPage(person: { principalId: string; contactId: string }, content: string) {
    return await world.harness.backend.handleChatCompletion({
      requestId: `chat-page: ${content}`,
      request: { model: 'companion', messages: [{ role: 'user', content }] },
      principal: { id: person.principalId, mode: 'api_key' },
      headers: {
        'content-type': 'application/json', 'x-user-id': person.principalId, 'x-user-name': 'Fleet operator',
        'x-session-id': 'garden', 'x-channel-privacy': 'private',
      },
      fleetGardenContact: { principalId: person.principalId, contactId: person.contactId },
    });
  }

  it('never goes on in the session another operator has started', async () => {
    world = await createTwoChannelWorld();
    const { eventBus, sessionManager } = world.harness;
    const samsContact = await world.contacts.resolveChannelIdentity('discord', SAM.authorId, SAM.authorName);
    const sam = { principalId: SAM_SIGNED_IN, contactId: samsContact.id };
    const speaking = Promise.withResolvers<void>();
    const switched = Promise.withResolvers<void>();
    world.replyWith({
      content: (async function* () {
        yield 'I hear ';
        speaking.resolve();
        await switched.promise;
        yield 'you.';
      })(),
    });
    const robins = onTheChatPage(world.robin, 'this is Robin');
    await speaking.promise;

    const waiting = Promise.withResolvers<void>();
    eventBus.on('agent.turn.performance', ({ stage }) => { if (stage === 'transport_received') waiting.resolve(); });
    const sams = onTheChatPage(sam, 'this is Sam');
    await waiting.promise;
    // What `session new` does while she answers Robin, for all API channels at once.
    sessionManager.setActiveContextSession('api:started-by-robin');
    switched.resolve();
    await robins;

    expect(await sams).toMatchObject({ ok: false });
    expect(await onTheChatPage(sam, 'Sam again')).toMatchObject({ ok: false });
    expect(world.wire).toHaveLength(1);
  });
});
