import { describe, expect, it, vi } from 'vitest';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import {
  describeBondedChannel,
  describeEarlierConversation,
  readOwnChannelLines,
  resolveBondedSessionTimeline,
  resolveChannelPlatformKey,
  sortBondedTimelineEntries,
  type TurnChannelBond,
  type TurnChannelBondInput,
} from './channel-bond.js';
import { CHANNEL_BOND_METADATA_KEY, parseChannelBondEntryMarker, toForeignEntry } from './channel-bond-entry.js';
import type { CrossChannelContinuityPort } from './cross-channel-continuity-port.js';
import type { CompactionSummary, SessionEntry } from './types.js';

const NOW = 1_700_000_600_000;
const SPAN_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MESSAGES = 'discord:100';
const APP = companionUiThreadChannelId(
  createCompanionId('11111111-1111-4111-8111-111111111111'),
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
);

function makeEntry(overrides: Partial<SessionEntry> & Pick<SessionEntry, 'id' | 'channelId'>): SessionEntry {
  return {
    role: 'user',
    content: `message ${overrides.id}`,
    authorId: 'morgan-test-user',
    authorName: 'Partner',
    timestamp: NOW - 60_000,
    channelVisibility: 'private',
    ...overrides,
  };
}

function readsOf(channelLines: Record<string, SessionEntry[]>) {
  return {
    getRecent: vi.fn((channelId: string, limit: number) => (
      (channelLines[channelId] ?? []).slice(-Math.max(0, limit))
    )),
  };
}

function bondOf(...identities: Array<[channel: string, userId: string]>): TurnChannelBondInput {
  const bondedIdentities = identities.map(([channel, userId]) => ({ channel, userId }));
  return {
    currentIdentity: bondedIdentities[0]!, bondedIdentities, conversationChannelIds: [], trustLevel: 'primary',
  };
}

const MORGAN = bondOf(
  ['discord', 'morgan-test-user'],
  ['telegram', 'morgan-test-user'],
  ['api', 'morgan-test-user'],
);

/** The timeline of `current`, given the lines of the person's own channels and of the other channels they were active in. */
function resolveTimeline(options: {
  current?: string;
  channelMeta?: Parameters<typeof resolveBondedSessionTimeline>[0]['channelMeta'];
  bond?: TurnChannelBondInput;
  continuityUserId?: string;
  ownEntries?: SessionEntry[];
  ownChannels?: Record<string, SessionEntry[]>;
  rooms?: Record<string, SessionEntry[]>;
  summaries?: CompactionSummary[];
  /** What the person says in this turn. */
  messageText?: string;
} = {}) {
  const current = options.current ?? MESSAGES;
  const ownChannelLines = options.ownChannels ?? {};
  const rooms = options.rooms ?? {};
  const bond: TurnChannelBond = {
    input: options.bond ?? MORGAN,
    ...(options.ownChannels
      ? {
        ownConversation: [current, ...Object.keys(ownChannelLines)]
          .map(channelId => ({ channelId, sessionIds: [channelId] })),
      }
      : {}),
    reads: {
      ownChannels: { ...readsOf(ownChannelLines), getCompactionSummaries: () => options.summaries ?? [] },
      rooms: readsOf(rooms),
      resolveCurrentSessionId: channelId => channelId,
    },
  };
  const crossChannelContinuity: CrossChannelContinuityPort = {
    append: () => null,
    getMerged: () => [],
    getActiveChannels: () => Object.entries(rooms).map(([channelId, entries]) => ({
      channelId, channelVisibility: 'invite_only', lastTimestamp: entries.at(-1)?.timestamp ?? 0,
    })),
    parseProvenance: () => null,
    getHealth: () => ({ status: 'wired', detail: 'test' }),
  };
  return resolveBondedSessionTimeline({
    bond,
    continuityUserId: 'continuityUserId' in options ? options.continuityUserId : 'contact-1',
    sourceChannelId: current,
    channelMeta: options.channelMeta ?? { isDirectMessage: true },
    ownEntries: options.ownEntries ?? [],
    ownChannelLines: readOwnChannelLines({
      bond, sourceChannelId: current, estimatedCount: 50, tokenBudget: 10_000, maxHistorySpanMs: SPAN_MS, nowMs: NOW,
    }),
    crossChannelContinuity,
    maxHistorySpanMs: SPAN_MS,
    turnBudgetCharacteristics: { messageText: options.messageText },
    nowMs: NOW,
  });
}

function contentsOf(result: ReturnType<typeof resolveTimeline>): string[] {
  return (result?.entries ?? []).map(entry => entry.content);
}

describe('resolveChannelPlatformKey', () => {
  it('derives platform keys from channel ids and identity channels', () => {
    expect(resolveChannelPlatformKey('discord:1234')).toBe('discord');
    expect(resolveChannelPlatformKey('123456789012')).toBe('discord');
    expect(resolveChannelPlatformKey('discord-voice:55')).toBe('discord');
    expect(resolveChannelPlatformKey('telegram:777')).toBe('telegram');
    expect(resolveChannelPlatformKey('api:mobile:session-1')).toBe('api');
    expect(resolveChannelPlatformKey('satellite:presence')).toBe('satellite');
    expect(resolveChannelPlatformKey('discord')).toBe('discord');
    expect(resolveChannelPlatformKey('')).toBeNull();
    expect(resolveChannelPlatformKey('   ')).toBeNull();
  });

  it('gives the thread of a signed-in person the identity of the app, and a device of a room its own', () => {
    expect(resolveChannelPlatformKey(APP)).toBe('companion-ui');
    expect(resolveChannelPlatformKey('companion-ui')).toBe('companion-ui');
    expect(resolveChannelPlatformKey(`hub-device:${'a'.repeat(64)}`)).toBe('hub-device');
  });
});

describe('describeBondedChannel', () => {
  it.each([
    ['200000000000000002', 'Discord'],
    ['discord-voice:55', 'Discord'],
    [APP, 'the app'],
    ['telegram:777', 'telegram'],
    [' ', 'another channel'],
  ])('names %s in words a reader understands', (channelId, name) => {
    expect(describeBondedChannel(channelId)).toBe(name);
  });
});

describe('parseChannelBondEntryMarker', () => {
  it('round-trips a marker embedded in a metadata envelope', () => {
    const metadata = JSON.stringify({
      other: { keep: true },
      [CHANNEL_BOND_METADATA_KEY]: {
        kind: 'channel_bond',
        sourceChannelId: 'telegram:777',
        sourceVisibility: 'private',
      },
    });
    expect(parseChannelBondEntryMarker(metadata)).toEqual({
      kind: 'channel_bond',
      sourceChannelId: 'telegram:777',
      sourceVisibility: 'private',
    });
  });

  it('returns null for absent, malformed, or foreign metadata', () => {
    expect(parseChannelBondEntryMarker(undefined)).toBeNull();
    expect(parseChannelBondEntryMarker('not json channelBond')).toBeNull();
    expect(parseChannelBondEntryMarker(JSON.stringify({ turn: 'x' }))).toBeNull();
    expect(parseChannelBondEntryMarker(JSON.stringify({
      [CHANNEL_BOND_METADATA_KEY]: { kind: 'channel_bond', sourceChannelId: 'a', sourceVisibility: 'nonsense' },
    }))).toBeNull();
  });
});

describe('resolveBondedSessionTimeline', () => {
  it('interleaves the own channels of a person by timestamp with source markers', () => {
    const result = resolveTimeline({
      ownEntries: [
        makeEntry({ id: 1, channelId: MESSAGES, timestamp: NOW - 500_000, content: 'phone text' }),
        makeEntry({ id: 2, channelId: MESSAGES, role: 'assistant', timestamp: NOW - 490_000, content: 'phone reply' }),
      ],
      ownChannels: {
        'telegram:777': [
          makeEntry({ id: 7, channelId: 'telegram:777', timestamp: NOW - 400_000, content: 'bedroom voice' }),
        ],
        'api:mobile:sess': [
          makeEntry({ id: 3, channelId: 'api:mobile:sess', timestamp: NOW - 450_000, content: 'kitchen satellite' }),
          makeEntry({ id: 4, channelId: 'api:mobile:sess', role: 'assistant', timestamp: NOW - 440_000, content: 'kitchen reply' }),
        ],
      },
    });

    expect(result?.bondedEntryCount).toBe(3);
    expect(result?.memberChannelIds).toEqual(['api:mobile:sess', 'telegram:777']);
    expect(contentsOf(result)).toEqual([
      'phone text',
      'phone reply',
      'kitchen satellite',
      'kitchen reply',
      'bedroom voice',
    ]);
    const foreign = result?.entries.filter(entry => parseChannelBondEntryMarker(entry.metadata)) ?? [];
    expect(foreign).toHaveLength(3);
    for (const entry of foreign) {
      expect(entry.id).toBeLessThan(0);
      expect(entry.originChannelId).toBe(entry.channelId);
      expect(parseChannelBondEntryMarker(entry.metadata)?.sourceChannelId).toBe(entry.channelId);
    }
    // Own entries stay unmarked and keep their positive ids.
    const own = result?.entries.filter(entry => !parseChannelBondEntryMarker(entry.metadata)) ?? [];
    expect(own.map(entry => entry.id)).toEqual([1, 2]);
  });

  it('namespaces a source id of 0 to a strictly-negative foreign id (id contract holds for ids >= 0)', () => {
    const result = resolveTimeline({
      ownChannels: { 'telegram:777': [makeEntry({ id: 0, channelId: 'telegram:777', content: 'zero-id message' })] },
    });
    const foreign = result?.entries.filter(entry => parseChannelBondEntryMarker(entry.metadata)) ?? [];
    expect(foreign).toHaveLength(1);
    // `-0 < 0` is false in JS; the -1 offset keeps the id strictly negative.
    expect(foreign[0]?.id).toBeLessThan(0);
    expect(Object.is(foreign[0]?.id, -0)).toBe(false);
  });

  it('returns null when the turn does not come from a bonded identity on the platform of its channel', () => {
    const ownChannels = { 'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777' })] };
    expect(resolveTimeline({ ownChannels })).not.toBeNull();
    expect(resolveTimeline({
      ownChannels,
      bond: { ...MORGAN, bondedIdentities: MORGAN.bondedIdentities.slice(1) },
    })).toBeNull();
    // Another account of the same platform does not activate the bond.
    expect(resolveTimeline({
      ownChannels,
      bond: { ...MORGAN, currentIdentity: { channel: 'discord', userId: 'somebody-else' } },
    })).toBeNull();
    expect(resolveTimeline({ ownChannels, current: 'wyoming:kitchen' })).toBeNull();
  });

  it('returns null without a continuity identity', () => {
    const ownChannels = { 'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777' })] };
    expect(resolveTimeline({ ownChannels, continuityUserId: undefined })).toBeNull();
    expect(resolveTimeline({ ownChannels, continuityUserId: '  ' })).toBeNull();
  });

  it('returns null when no other channel has anything to add', () => {
    expect(resolveTimeline()).toBeNull();
    expect(resolveTimeline({ ownChannels: { 'telegram:777': [] } })).toBeNull();
    // A platform without a bonded identity.
    expect(resolveTimeline({
      rooms: { 'wyoming:kitchen': [makeEntry({ id: 5, channelId: 'wyoming:kitchen', channelVisibility: 'invite_only' })] },
    })).toBeNull();
  });

  it('excludes a room in which somebody else wrote', () => {
    const line = { channelId: 'telegram:group:777', channelVisibility: 'invite_only' };
    const byMorgan = makeEntry({ id: 7, ...line, content: 'by the bonded person' });
    const byAnother = makeEntry({ id: 8, ...line, authorId: 'unbonded-third-party', content: 'by somebody else' });

    expect(contentsOf(resolveTimeline({ rooms: { 'telegram:group:777': [byMorgan] } }))).toEqual(['by the bonded person']);
    expect(resolveTimeline({ rooms: { 'telegram:group:777': [byMorgan, byAnother] } })).toBeNull();
  });

  it('leaves out just the channel whose privacy cannot be read', () => {
    const result = resolveTimeline({
      ownChannels: {
        'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777', content: 'labelled' })],
        'api:mobile:sess': [
          makeEntry({ id: 3, channelId: 'api:mobile:sess', channelVisibility: undefined }),
          makeEntry({ id: 4, channelId: 'api:mobile:sess', channelVisibility: 'garbage-label' }),
        ],
      },
    });
    expect(result?.memberChannelIds).toEqual(['telegram:777']);
    expect(contentsOf(result)).toEqual(['labelled']);
  });

  it('judges every line on its own: a bonded room does not take the private messages out', () => {
    const rooms = {
      'api:mobile:sess': [
        makeEntry({ id: 3, channelId: 'api:mobile:sess', channelVisibility: 'invite_only', content: 'said in a room', timestamp: NOW - 90_000 }),
      ],
    };
    const ownChannels = {
      'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777', content: 'said in private' })],
    };

    const inPrivate = resolveTimeline({ ownChannels, rooms });
    expect(contentsOf(inPrivate)).toEqual(['said in a room', 'said in private']);
    expect(inPrivate?.memberChannelIds).toEqual(['api:mobile:sess', 'telegram:777']);
    // The same in a room: nothing private is rendered there.
    expect(contentsOf(resolveTimeline({
      ownChannels, rooms, channelMeta: { privacyLevel: 'invite_only' },
    }))).toEqual(['said in a room']);
  });

  describe('with one marked identity, which joins no channels', () => {
    const oneIdentity = bondOf(['discord', 'morgan-test-user']);
    const said = (...lines: Array<Partial<SessionEntry>>) => Object.fromEntries(lines.map((line, index) => {
      const channelId = `discord:20${index}`;
      return [channelId, [makeEntry({ id: 7, channelId, content: `${line.channelVisibility}`, ...line })]];
    }));

    it.each([
      [['invite_only', 'private'], ['invite_only']],
      [['invite_only', 'public'], ['public']],
      [['invite_only', 'garbage-label'], []],
    ])('lets the least private of its rooms decide for all: %j', (labels, shown) => {
      const rooms = said(...labels.map(channelVisibility => ({ channelVisibility })));
      expect(contentsOf(resolveTimeline({ bond: oneIdentity, rooms }))).toEqual(shown);
    });

    it('goes by the last line of a room to tell whether it is in use', () => {
      const line = { channelId: 'discord:200', channelVisibility: 'invite_only' };
      const rooms = {
        'discord:200': [
          makeEntry({ ...line, id: 6, content: 'eight days ago', timestamp: NOW - 8 * DAY_MS }),
          makeEntry({ ...line, id: 7, content: 'just now' }),
        ],
      };
      expect(contentsOf(resolveTimeline({ bond: oneIdentity, rooms }))).toEqual(['eight days ago', 'just now']);
    });
  });

  it('never renders higher-privacy content into a lower-privacy current channel', () => {
    expect(resolveTimeline({
      channelMeta: { privacyLevel: 'public' },
      ownEntries: [makeEntry({ id: 1, channelId: MESSAGES, channelVisibility: 'public' })],
      ownChannels: { 'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777', content: 'private confession' })] },
    })).toBeNull();
  });

  it('asks no trust between the own channels of a person, and the trust policy for everything else', () => {
    const lineOf = (channelId: string, channelVisibility: string) => ({
      [channelId]: [makeEntry({ id: 7, channelId, channelVisibility })],
    });
    const regular = { ...MORGAN, trustLevel: 'regular' as const };
    expect(resolveTimeline({ bond: regular, ownChannels: lineOf('telegram:777', 'private') })).not.toBeNull();

    // One bonded identity joins its own sessions as far as the trust reaches.
    const oneIdentity = bondOf(['api', 'morgan-test-user']);
    const otherSession = { current: 'api:desk:one', rooms: lineOf('api:mobile:sess', 'private') };
    expect(resolveTimeline({ ...otherSession, bond: oneIdentity })).not.toBeNull();
    expect(resolveTimeline({ ...otherSession, bond: { ...oneIdentity, trustLevel: 'regular' } })).toBeNull();
  });

  it('shows no private line of a channel that is not proven to be an own one', () => {
    const line = { id: 7, channelId: 'telegram:777' };
    expect(resolveTimeline({ rooms: { 'telegram:777': [makeEntry(line)] } })).toBeNull();
    expect(resolveTimeline({
      rooms: { 'telegram:777': [makeEntry({ ...line, channelVisibility: 'invite_only' })] },
    })).not.toBeNull();
  });

  it('goes back equally far in the channels of a person when the message names a time', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const talk = (channelId: string, firstLine: number, start: number) => Array.from({ length: 10 }, (_, index) => (
      makeEntry({
        id: index + 1, channelId, channelVisibility: channelId.startsWith('api') ? 'invite_only' : 'private',
        content: `line ${firstLine + 2 * index}`, timestamp: start + (firstLine + 2 * index) * 60_000,
      })
    ));
    const lines = {
      ownEntries: talk(MESSAGES, 1, NOW - 9 * HOUR_MS),
      ownChannels: { 'telegram:777': talk('telegram:777', 2, NOW - 9 * HOUR_MS) },
    };
    const linesFrom = (first: number, last: number) => (
      Array.from({ length: last - first + 1 }, (_, index) => `line ${first + index}`)
    );
    expect(contentsOf(resolveTimeline({ ...lines, messageText: 'I am hungry.' }))).toEqual(linesFrom(1, 20));

    const messageText = 'I ate five minutes ago.';
    const result = resolveTimeline({ ...lines, messageText });
    expect(contentsOf(result)).toEqual(linesFrom(9, 20));
    expect(result?.bondedEntryCount).toBe(6);
    // A room is not this conversation: it is not cut, and its newer lines do not take the place of these.
    const rooms = { 'api:mobile:sess': talk('api:mobile:sess', 101, NOW - 9 * HOUR_MS) };
    expect(contentsOf(resolveTimeline({ ...lines, rooms, messageText }))).toEqual([
      ...linesFrom(9, 20), ...rooms['api:mobile:sess'].map(entry => entry.content),
    ]);
  });

  it('drops own-log mirror notes whose source conversation is interleaved', () => {
    const mirrorMetadata = JSON.stringify({
      type: 'mirror',
      sourceChannelId: 'telegram:777',
      sourceRole: 'user',
      sourceVisibility: 'private',
      trustLevel: 'primary',
      mirroredAt: NOW - 400_000,
      truncated: false,
    });
    const result = resolveTimeline({
      ownEntries: [
        makeEntry({ id: 1, channelId: MESSAGES, timestamp: NOW - 500_000 }),
        makeEntry({
          id: 2,
          channelId: MESSAGES,
          role: 'system',
          timestamp: NOW - 400_000,
          content: 'Partner [from telegram:777]: bedroom voice',
          metadata: mirrorMetadata,
        }),
      ],
      ownChannels: {
        'telegram:777': [
          makeEntry({ id: 7, channelId: 'telegram:777', timestamp: NOW - 400_000, content: 'bedroom voice' }),
        ],
      },
    });

    expect(result?.suppressedMirrorEntryCount).toBe(1);
    expect(result?.entries.some(entry => entry.role === 'system')).toBe(false);
    expect(result?.entries.filter(entry => entry.content === 'bedroom voice')).toHaveLength(1);
  });

  it('excludes member entries whose metadata envelope cannot be preserved', () => {
    expect(contentsOf(resolveTimeline({
      ownChannels: {
        'telegram:777': [
          makeEntry({ id: 7, channelId: 'telegram:777', content: 'clean', timestamp: NOW - 200_000 }),
          makeEntry({ id: 8, channelId: 'telegram:777', content: 'broken metadata', metadata: '{{{not json', timestamp: NOW - 100_000 }),
        ],
      },
    }))).toEqual(['clean']);
  });

  it('preserves existing metadata (intake taint) alongside the bond marker', () => {
    const intakeScreening = { schemaVersion: 1, mode: 'enforce', withheld: false, envelopes: [{ ref: 'x' }] };
    const result = resolveTimeline({
      ownChannels: {
        'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777', metadata: JSON.stringify({ intakeScreening }) })],
      },
    });
    const parsed = JSON.parse(result?.entries[0]?.metadata ?? '{}') as Record<string, unknown>;
    expect(parsed.intakeScreening).toEqual(intakeScreening);
    expect(parsed[CHANNEL_BOND_METADATA_KEY]).toMatchObject({ kind: 'channel_bond' });
  });

  it('only merges conversational entries from members', () => {
    expect(contentsOf(resolveTimeline({
      ownChannels: {
        'telegram:777': [
          makeEntry({ id: 6, channelId: 'telegram:777', role: 'system', content: 'system note', timestamp: NOW - 300_000 }),
          makeEntry({ id: 7, channelId: 'telegram:777', role: 'tool', content: 'tool output', timestamp: NOW - 250_000 }),
          makeEntry({ id: 8, channelId: 'telegram:777', content: 'actual message', timestamp: NOW - 200_000 }),
        ],
      },
    }))).toEqual(['actual message']);
  });

  it('shows nothing older than a week', () => {
    // Outside the history span the newest five lines still count as recent.
    const linesFrom = (timestamp: number) => ({
      'telegram:777': [makeEntry({ id: 7, channelId: 'telegram:777', timestamp })],
    });
    expect(resolveTimeline({ ownChannels: linesFrom(NOW - 6 * DAY_MS) })).not.toBeNull();
    expect(resolveTimeline({ ownChannels: linesFrom(NOW - 8 * DAY_MS) })).toBeNull();
  });
});

describe('readOwnChannelLines', () => {
  const OTHER = 'telegram:777';
  const summaryOf = (coveredUpTo: number): CompactionSummary => ({
    id: coveredUpTo + 1, channelId: OTHER, summary: `up to ${coveredUpTo}`, coveredUpTo, createdAt: NOW,
  });

  function readLines(options: {
    lineCount: number; tokenBudget: number; summaries?: CompactionSummary[];
    /** Long results of what she looked up after the last line. */
    toolResults?: number;
  }) {
    const { lineCount, toolResults = 0 } = options;
    const lines = Array.from({ length: lineCount + toolResults }, (_, index) => makeEntry({
      id: index + 1, channelId: OTHER, timestamp: NOW - (lineCount + toolResults - index) * 1_000,
      ...(index < lineCount ? {} : { role: 'tool' as const, content: 'found it '.repeat(400) }),
    }));
    const { getRecent } = readsOf({ [OTHER]: lines });
    const [read] = readOwnChannelLines({
      bond: {
        input: MORGAN,
        ownConversation: [{ channelId: MESSAGES, sessionIds: [MESSAGES] }, { channelId: OTHER, sessionIds: [OTHER] }],
        reads: {
          ownChannels: { getRecent, getCompactionSummaries: () => options.summaries ?? [] },
          rooms: readsOf({}),
          resolveCurrentSessionId: channelId => channelId,
        },
      },
      sourceChannelId: MESSAGES,
      estimatedCount: 30,
      tokenBudget: options.tokenBudget,
      maxHistorySpanMs: SPAN_MS,
      nowMs: NOW,
    });
    return { read, askedFor: getRecent.mock.calls.map(([, limit]) => limit) };
  }

  it('reads as far back as the history of the current channel does', () => {
    const { read } = readLines({ lineCount: 200, tokenBudget: 1_000_000 });
    expect(read?.entries).toHaveLength(200);
  });

  it('stops as soon as it has more lines than the budget holds', () => {
    const { read, askedFor } = readLines({ lineCount: 5_000, tokenBudget: 1_000 });
    expect(askedFor.length).toBeGreaterThan(1);
    expect(askedFor.at(-1)).toBeLessThan(500);
    expect(read?.entries.at(-1)?.content).toBe('message 5000');
  });

  it('counts only lines that are shown against the budget', () => {
    const { read } = readLines({ lineCount: 40, toolResults: 30, tokenBudget: 7_000 });
    expect(read?.entries.map(entry => entry.content)).toEqual(
      Array.from({ length: 40 }, (_, index) => `message ${index + 1}`),
    );
  });

  it('leaves out what the latest summary covers, and hands the summary in', () => {
    const { read, askedFor } = readLines({
      lineCount: 5_000, tokenBudget: 1_000_000, summaries: [summaryOf(2_000), summaryOf(4_990)],
    });
    expect(read?.entries.map(entry => entry.content)).toEqual(
      Array.from({ length: 10 }, (_, index) => `message ${4_991 + index}`),
    );
    expect(read?.summary).toEqual(summaryOf(4_990));
    expect(askedFor).toEqual([30]);
  });
});

describe('describeEarlierConversation', () => {
  const summary: CompactionSummary = {
    id: 40, channelId: 'telegram:777', summary: 'They planned a trip.', coveredUpTo: 39, createdAt: NOW,
  };
  const own = makeEntry({ id: 1, channelId: MESSAGES, timestamp: NOW - 5_000, content: 'own line' });
  const timeline = resolveTimeline({
    ownEntries: [own],
    ownChannels: {
      'telegram:777': [
        makeEntry({ id: 41, channelId: 'telegram:777', timestamp: NOW - 4_000 }),
        makeEntry({ id: 42, channelId: 'telegram:777', timestamp: NOW - 3_000 }),
      ],
    },
  })!;
  const lines = [{ channelId: 'telegram:777', entries: timeline.entries.slice(1), summary }];

  it('tells what was said before, and how many lines are not shown', () => {
    expect(describeEarlierConversation(timeline, timeline.entries, lines))
      .toMatch(/^\[via telegram\] Earlier conversation:\n[^]*They planned a trip\.[^]*<\/untrusted_compaction_summary>$/u);
    expect(describeEarlierConversation(timeline, timeline.entries.slice(2), [{ ...lines[0]!, summary: undefined }]))
      .toBe('Earlier lines of this conversation that are neither shown nor summarized here: about 2. '
        + 'session action="search" or action="grep" finds them.');
  });

  it('is empty for a channel that has no line in the timeline, or no summary, and for rooms', () => {
    const elsewhere = { channelId: 'telegram:888', entries: [], summary };
    expect(describeEarlierConversation(timeline, [], [elsewhere])).toBe('');
    expect(describeEarlierConversation(timeline, timeline.entries, [{ ...lines[0]!, summary: undefined }])).toBe('');
    expect(describeEarlierConversation(timeline, [], [])).toBe('');
  });
});

describe('sortBondedTimelineEntries', () => {
  it('orders by timestamp, and at the same instant own entries first and each channel as it was said', () => {
    const said = (channelId: string, contents: string[]) => contents.map((content, index) => (
      makeEntry({ id: index + 7, channelId, timestamp: NOW, content })
    ));
    const foreign = said('telegram:777', ['question', 'answer']).map(entry => toForeignEntry(entry, 'telegram:777')!);
    const own = said(MESSAGES, ['own question', 'own answer']);
    const contents = ['own question', 'own answer', 'question', 'answer'];
    expect(sortBondedTimelineEntries([...foreign, ...own]).map(entry => entry.content)).toEqual(contents);
    expect(sortBondedTimelineEntries([...own, ...foreign].reverse()).map(entry => entry.content)).toEqual(contents);
  });
});
