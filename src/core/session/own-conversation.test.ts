import { fromPartial } from '@total-typescript/shoehorn';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { composeCompanionDmChannelId } from '../../shared/contracts/companion-channels.js';
import { isOwnChannel, isOwnSession } from '../../shared/contracts/own-conversation.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import { resolveConversationScopeFromMetadata, type ConversationScope } from './conversation-scope.js';
import { OwnConversationResolver, type OwnConversationTurn } from './own-conversation.js';

const logged = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('../../shared/logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../shared/logger.js')>(),
  createComponentLogger: () => ({ ...logged, error: vi.fn() }),
}));

const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const OTHER_COMPANION = createCompanionId('22222222-2222-4222-8222-222222222222');
const ROBIN_ON_DISCORD = '100000000000000001';
const ROBIN_SIGNED_IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MESSAGES = '200000000000000002';
const APP = companionUiThreadChannelId(COMPANION, ROBIN_SIGNED_IN);

interface StoredTalk {
  archives?: string[];
  privacy?: ChannelPrivacy | null;
  authors?: Array<string | null>;
  saidInGroup?: boolean;
  /** Lines may be missing in the search index. */
  unproven?: boolean;
}

const stored = new Map<string, StoredTalk>();
const routes = new Map<string, string>();
const windowedRooms = new Set<string>();
const readUserLineSpeakers = vi.fn(async (sessionIds: readonly string[]) => {
  const talk = stored.get(sessionIds[0]!);
  return talk?.unproven
    ? undefined
    : { authorIds: new Set(talk?.authors ?? []), saidInGroup: talk?.saidInGroup ?? false };
});

function newResolver(): OwnConversationResolver {
  return new OwnConversationResolver({
    store: {
      getStoredConversation: sessionId => ({
        sessionIds: [sessionId, ...stored.get(sessionId)?.archives ?? []],
        storedChannelPrivacy: stored.get(sessionId)?.privacy ?? null,
        lastMessageAt: 0,
      }),
      readUserLineSpeakers,
    },
    listSessionRoutes: () => [...routes].map(([sourceChannelId, activeLogicalSessionId]) => (
      fromPartial({ sourceChannelId, activeLogicalSessionId })
    )),
    resolveRoomContentWindow: channelId => (
      windowedRooms.has(channelId) ? { kind: 'windowed', floorMs: 1 } : { kind: 'unwindowed' }
    ),
  });
}

function privateScope(channelId: string): ConversationScope {
  return resolveConversationScopeFromMetadata({
    channelId,
    isDirectMessage: true,
    contact: { contactId: 'contact-robin' },
    channelMeta: { isDirectMessage: true, privacyLevel: 'private' },
  });
}

/** Robin writes in the app; both the app and the Discord account are bonded. */
function inTheApp(overrides: Partial<OwnConversationTurn['bond']> = {}): OwnConversationTurn {
  return {
    sourceChannelId: APP,
    logicalSessionId: APP,
    scope: privateScope(APP),
    bond: {
      currentIdentity: { channel: 'companion-ui', userId: ROBIN_SIGNED_IN },
      bondedIdentities: [
        { channel: 'companion-ui', userId: ROBIN_SIGNED_IN },
        { channel: 'discord', userId: ROBIN_ON_DISCORD },
      ],
      conversationChannelIds: [MESSAGES, APP],
      trustLevel: 'trusted',
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  stored.clear();
  routes.clear();
  windowedRooms.clear();
  stored.set(MESSAGES, { privacy: 'private', authors: [ROBIN_ON_DISCORD] });
  stored.set(APP, { privacy: 'private', authors: [ROBIN_SIGNED_IN] });
});

describe('the private channels that are one conversation with a turn', () => {
  it('are the channel of the turn and the person\'s other private messages, with their archives', async () => {
    stored.set(MESSAGES, {
      privacy: 'private', authors: [ROBIN_ON_DISCORD], archives: [`${MESSAGES}#20261101_a`, `${MESSAGES}#20261201_b`],
    });

    const own = await newResolver().resolve(inTheApp());
    expect(own).toEqual([
      { channelId: APP, sessionIds: [APP] },
      { channelId: MESSAGES, sessionIds: [MESSAGES, `${MESSAGES}#20261101_a`, `${MESSAGES}#20261201_b`] },
    ]);
    expect(isOwnChannel(own, MESSAGES)).toBe(true);
    expect(isOwnSession(own, `${MESSAGES}#20261101_a`)).toBe(true);
    // A look at the beginning of an id proves nothing.
    expect(isOwnSession(own, `${MESSAGES}#20261101_a-2`)).toBe(false);
    expect(isOwnSession(own, `${MESSAGES}:session:20261224-aaaaaaaa`)).toBe(false);
    expect(isOwnSession(undefined, MESSAGES)).toBe(false);
  });

  it('hold the session of today after a reset, and none the owner has retired', async () => {
    const today = `${MESSAGES}:session:20261224T100000-aaaaaaaa`;
    routes.set(MESSAGES, today);
    stored.set(today, { privacy: 'private', authors: [ROBIN_ON_DISCORD], archives: [`${today}#20261224_a`] });

    const own = await newResolver().resolve(inTheApp());
    expect(own?.[1]).toEqual({ channelId: MESSAGES, sessionIds: [today, `${today}#20261224_a`] });
    expect(isOwnSession(own, MESSAGES)).toBe(false);
  });

  it('are found from the first message of a conversation on', async () => {
    stored.delete(APP);
    await expect(newResolver().resolve(inTheApp())).resolves.toHaveLength(2);
  });

  it('are proven by the lines of people: what the runtime said itself does not count', async () => {
    stored.set(MESSAGES, {
      privacy: 'private', authors: ['scheduler', ROBIN_ON_DISCORD, 'system:intention', 'internal:reflection'],
    });
    const own = await newResolver().resolve(inTheApp());
    expect(own?.map(({ channelId }) => channelId)).toEqual([APP, MESSAGES]);
  });

  it('are asked for only when two identities are bonded and the person has another channel', async () => {
    const resolver = newResolver();
    const [app] = inTheApp().bond.bondedIdentities;
    await expect(resolver.resolve(inTheApp({ bondedIdentities: [app!] }))).resolves.toBeUndefined();
    await expect(resolver.resolve(inTheApp({ conversationChannelIds: [APP] }))).resolves.toBeUndefined();
    expect(readUserLineSpeakers).not.toHaveBeenCalled();
    expect(logged.debug).not.toHaveBeenCalled();
  });

  it('do not exist when no other channel is proven, whatever else is bonded', async () => {
    // A third platform with a few old lines in an invite-only room.
    stored.set('telegram:-100', { privacy: 'invite_only', authors: ['robin-telegram'] });
    const [app] = inTheApp().bond.bondedIdentities;
    await expect(newResolver().resolve(inTheApp({
      bondedIdentities: [app!, { channel: 'telegram', userId: 'robin-telegram' }],
      conversationChannelIds: [MESSAGES, 'telegram:-100', APP],
    }))).resolves.toBeUndefined();
  });

  it('take in one channel at a time', async () => {
    stored.set('telegram:777', { privacy: 'private', authors: ['robin-telegram'] });
    stored.set('200000000000000003', { privacy: 'private', authors: [ROBIN_ON_DISCORD, '100000000000000009'] });
    const bond = inTheApp().bond;
    const own = await newResolver().resolve(inTheApp({
      bondedIdentities: [...bond.bondedIdentities, { channel: 'telegram', userId: 'robin-telegram' }],
      conversationChannelIds: ['200000000000000003', MESSAGES, 'telegram:777', APP],
    }));
    expect(own?.map(({ channelId }) => channelId)).toEqual([APP, MESSAGES, 'telegram:777']);
  });
});

describe('a channel stays a conversation of its own', () => {
  const refused = async (turn = inTheApp()) => {
    await expect(newResolver().resolve(turn)).resolves.toBeUndefined();
    return logged.debug.mock.calls.map(([, { reason }]) => reason);
  };

  it.each<[reason: string, talk: StoredTalk]>([
    ['not_stored_as_private', { privacy: null, authors: [ROBIN_ON_DISCORD] }],
    ['not_stored_as_private', { privacy: 'invite_only', authors: [ROBIN_ON_DISCORD] }],
    ['no_user_line', { privacy: 'private', authors: [] }],
    // Lines of the runtime itself do not prove whose conversation it is.
    ['no_user_line', { privacy: 'private', authors: ['scheduler', 'system:intention'] }],
    ['user_line_by_somebody_else', { privacy: 'private', authors: [ROBIN_ON_DISCORD, 'scheduler-of-sam'] }],
    ['user_line_by_somebody_else', { privacy: 'private', authors: [ROBIN_ON_DISCORD, '100000000000000009'] }],
    // A line that does not say who wrote it.
    ['user_line_by_somebody_else', { privacy: 'private', authors: [ROBIN_ON_DISCORD, null] }],
    // The id of another platform proves nothing on this one.
    ['user_line_by_somebody_else', { privacy: 'private', authors: [ROBIN_SIGNED_IN] }],
    ['user_lines_unproven', { privacy: 'private', authors: [ROBIN_ON_DISCORD], unproven: true }],
    ['not_one_to_one', { privacy: 'private', authors: [ROBIN_ON_DISCORD], saidInGroup: true }],
  ])('%s', async (reason, talk) => {
    stored.set(MESSAGES, talk);
    expect(await refused()).toEqual([reason]);
  });

  it('when the platform has no bonded identity: a Hub display, a shard, an account without the flag', async () => {
    const others = [`hub-device:${'a'.repeat(64)}`, 'shard:one:human', 'telegram:777', 'api:robin'];
    for (const channelId of others) stored.set(channelId, { privacy: 'private', authors: [ROBIN_SIGNED_IN] });
    expect(await refused(inTheApp({ conversationChannelIds: others })))
      .toEqual(others.map(() => 'platform_not_bonded'));
  });

  it('when it is a chat between companions or a room with a presence window', async () => {
    const companions = composeCompanionDmChannelId(COMPANION, OTHER_COMPANION);
    const voice = 'discord-voice:300000000000000003';
    windowedRooms.add(voice);
    for (const channelId of [companions, voice]) stored.set(channelId, { privacy: 'private', authors: [ROBIN_ON_DISCORD] });
    const { bond } = inTheApp();
    expect(await refused(inTheApp({
      bondedIdentities: [...bond.bondedIdentities, { channel: 'companion-dm', userId: ROBIN_ON_DISCORD }],
      conversationChannelIds: [companions, voice],
    }))).toEqual(['not_one_to_one', 'not_one_to_one']);
  });

  it('when the turn itself is not private and one to one', async () => {
    const turn = inTheApp();
    const scopes: ConversationScope[] = [
      resolveConversationScopeFromMetadata({ channelId: APP, isDirectMessage: false, channelMeta: { privacyLevel: 'private' } }),
      // What the operator labelled the channel counts more than how the message came in.
      { ...turn.scope, envelope: { ...turn.scope.envelope, channelPrivacy: 'invite_only' } },
      { ...turn.scope, envelope: { ...turn.scope.envelope, broadcast: true } },
      // What the turn produces goes somewhere else.
      { ...turn.scope, audienceChannelId: composeCompanionDmChannelId(COMPANION, OTHER_COMPANION) },
    ];
    for (const scope of scopes) {
      vi.clearAllMocks();
      expect(await refused({ ...turn, scope })).toEqual(['turn_not_private_one_to_one']);
    }
    expect(readUserLineSpeakers).not.toHaveBeenCalled();
  });

  it('when somebody else speaks on the platform of the turn, or in a room with a presence window', async () => {
    expect(await refused(inTheApp({ currentIdentity: { channel: 'companion-ui', userId: 'somebody-else' } })))
      .toEqual(['turn_not_private_one_to_one']);
    vi.clearAllMocks();
    windowedRooms.add(APP);
    expect(await refused()).toEqual(['turn_not_private_one_to_one']);
  });

  it('when the turn was put into another stored conversation than its own', async () => {
    expect(await refused({ ...inTheApp(), logicalSessionId: 'api:somebody' })).toEqual(['turn_in_another_session']);
  });

  it.each<[reason: string, talk: StoredTalk]>([
    ['user_line_by_somebody_else', { authors: [ROBIN_SIGNED_IN, 'somebody-else'] }],
    ['user_line_by_somebody_else', { authors: [ROBIN_SIGNED_IN, null] }],
    ['not_one_to_one', { authors: [ROBIN_SIGNED_IN], saidInGroup: true }],
    ['user_lines_unproven', { authors: [ROBIN_SIGNED_IN], unproven: true }],
  ])('when the conversation of the turn is not the person\'s alone: %s', async (reason, talk) => {
    stored.set(APP, { privacy: 'private', ...talk });
    expect(await refused()).toEqual([reason]);
  });

  it('for a turn whose lines cannot be read, and only for that one', async () => {
    readUserLineSpeakers.mockRejectedValueOnce(new Error('connection lost'));
    const resolver = newResolver();
    await expect(resolver.resolve(inTheApp())).resolves.toBeUndefined();
    expect(logged.warn).toHaveBeenCalledOnce();
    await expect(resolver.resolve(inTheApp())).resolves.toHaveLength(2);
  });
});

describe('the log of refused channels', () => {
  it('says once why a channel stays apart, and louder when it was joined before', async () => {
    const resolver = newResolver();
    await resolver.resolve(inTheApp());
    expect(logged.debug).not.toHaveBeenCalled();

    stored.set(MESSAGES, { privacy: 'private', authors: [ROBIN_ON_DISCORD, '100000000000000009'] });
    await resolver.resolve(inTheApp());
    await resolver.resolve(inTheApp());
    expect(logged.info.mock.calls).toEqual([[
      expect.any(String), { channelId: MESSAGES, reason: 'user_line_by_somebody_else' },
    ]]);

    stored.set(MESSAGES, { privacy: 'private', authors: [ROBIN_ON_DISCORD], unproven: true });
    await resolver.resolve(inTheApp());
    expect(logged.debug.mock.calls).toEqual([[
      expect.any(String), { channelId: MESSAGES, reason: 'user_lines_unproven' },
    ]]);
  });
});
