import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildSessionMetadataWithTurn } from '../../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../../core/session/types.js';
import type { TurnID } from '../../../shared/contracts/runtime.js';
import { FakeEpisodicPool } from '../../../test-support/fake-postgres-episodic-pool.js';
import { randomSource } from '../../../test-support/random-source.js';
import { sessionEntryReader } from '../../../test-support/session-entry-reader.js';
import { PostgresEpisodicStore } from '../episodic/postgres-store.js';
import type { EpisodeCreateInput } from '../episodic/store-port.js';
import { resolveEpisodeSessionEntryTurnId } from '../episodic/turn-reference.js';
import {
  formatEpisodeDrilldown,
  retrieveEpisodeDrilldown,
} from './episode-drilldown.js';

const NOW = new Date('2026-07-18T12:00:00.000Z');
const CURRENT_CHANNEL = 'api:current-room';
const SESSION_ID = 'session:episode-drilldown';

function turnId(index: number): TurnID {
  return `00000000-0000-7000-a000-${index.toString().padStart(12, '0')}` as TurnID;
}

function entry(
  id: number,
  role: 'user' | 'assistant',
  content: string,
  turn: TurnID,
): SessionEntry {
  return {
    id,
    channelId: CURRENT_CHANNEL,
    role,
    content,
    timestamp: Date.UTC(2026, 6, 18, 10, id),
    authorName: role === 'user' ? 'Partner' : 'Companion',
    metadata: buildSessionMetadataWithTurn(undefined, {
      turnId: turn,
      requestId: `request-${id}`,
      role,
    }),
  };
}

function episode(
  id: string,
  startedAt: string,
  options: {
    channelId?: string;
    participantContactIds?: string[];
    span?: boolean;
  } = {},
): EpisodeCreateInput {
  const channelId = options.channelId ?? CURRENT_CHANNEL;
  return {
    id,
    title: `Episode ${id}`,
    landmark: `The remembered event for ${id}.`,
    startedAt,
    endedAt: startedAt,
    threadId: 'thread:shared-topic',
    channelId,
    participantContactIds: options.participantContactIds ?? ['contact:current'],
    salience: { score: 0.7 },
    affect: { labels: ['focused'] },
    themes: ['shared topic'],
    spanRefs: options.span === false
      ? []
      : [{
        spanId: `span-${id}`,
        channelId,
        sessionId: SESSION_ID,
        startTurnId: turnId(2),
        endTurnId: turnId(3),
      }],
    artifactRefs: options.span === false ? [{ artifactId: `artifact-${id}` }] : [],
    provenanceRefs: [],
  };
}

/** What a span shows by definition: from the first line of its start turn to the last one of its end turn. */
function spanByDefinition(lines: readonly SessionEntry[], startTurnId: string, endTurnId: string) {
  const turns = lines.map(resolveEpisodeSessionEntryTurnId);
  const first = turns.indexOf(startTurnId);
  const last = turns.lastIndexOf(endTurnId);
  if (first < 0 || last < 0) return 'compacted';
  if (first > last) return 'reversed';
  return lines.slice(first, last + 1)
    .filter(line => line.role === 'user' || line.role === 'assistant')
    .map(line => line.content);
}

async function makeStore(): Promise<PostgresEpisodicStore> {
  const store = new PostgresEpisodicStore(
    new FakeEpisodicPool() as unknown as Pool,
    { now: () => NOW },
  );
  await store.createCompanionAuthoredEpisode(episode('root', '2026-07-18T10:00:00.000Z'));
  await store.createCompanionAuthoredEpisode(episode('arc-visible', '2026-07-18T10:05:00.000Z', { span: false }));
  await store.createCompanionAuthoredEpisode(episode('arc-hidden', '2026-07-18T10:10:00.000Z', {
    channelId: 'api:protected-room',
    participantContactIds: ['contact:protected'],
    span: false,
  }));
  await store.createCompanionAuthoredEpisode(episode('thread-visible', '2026-07-18T10:15:00.000Z', { span: false }));
  await store.createCompanionAuthoredEpisode(episode('thread-hidden', '2026-07-18T10:20:00.000Z', {
    channelId: 'api:protected-room',
    participantContactIds: ['contact:protected'],
    span: false,
  }));
  await store.writeEpisodeArc({
    sourceEpisodeId: 'root',
    targetEpisodeId: 'arc-visible',
    arcKind: 'continuation',
    salience: 0.8,
    confidence: 0.9,
    themes: ['shared topic'],
    spanRefs: [],
    artifactRefs: [],
    provenanceRefs: [],
  });
  await store.writeEpisodeArc({
    sourceEpisodeId: 'root',
    targetEpisodeId: 'arc-hidden',
    arcKind: 'same_theme',
    salience: 0.8,
    confidence: 0.9,
    themes: ['shared topic'],
    spanRefs: [],
    artifactRefs: [],
    provenanceRefs: [],
  });
  return store;
}

describe('retrieveEpisodeDrilldown', () => {
  it('expands exact source turns and wires visible arc/thread siblings', async () => {
    const store = await makeStore();
    const listMemberships = vi.spyOn(store, 'listEpisodeArcsForEpisode');
    const sessionReader = sessionEntryReader([
      entry(1, 'user', 'Before the episode.', turnId(1)),
      entry(2, 'user', 'The exact partner turn.', turnId(2)),
      entry(3, 'assistant', 'The exact companion turn.', turnId(3)),
      entry(4, 'assistant', 'After the episode.', turnId(4)),
    ]);
    const readLines = vi.spyOn(sessionReader, 'getEntriesInRange');

    const result = await retrieveEpisodeDrilldown(store, sessionReader, {
      episodeId: 'root',
      channelId: CURRENT_CHANNEL,
      trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false },
      siblingLimit: 10,
    });

    expect(result).not.toBeNull();
    expect(readLines).toHaveBeenCalledWith(SESSION_ID, 2, 3);
    expect(result?.spans[0].turns.map(turn => turn.content)).toEqual([
      'The exact partner turn.',
      'The exact companion turn.',
    ]);
    expect(result?.arcSiblings.map(sibling => sibling.episode.id)).toEqual(['arc-visible']);
    expect(result?.threadSiblings.map(sibling => sibling.id)).toEqual([
      'arc-visible',
      'thread-visible',
    ]);
    expect(listMemberships).toHaveBeenCalledWith('root', {
      direction: 'both',
      limit: 10,
      offset: 0,
    });

    const formatted = formatEpisodeDrilldown(result!);
    expect(formatted).toContain('The exact partner turn.');
    expect(formatted).toContain('continuation');
    expect(formatted).toContain('thread-visible');
    expect(formatted).not.toContain('arc-hidden');
    expect(formatted).not.toContain('thread-hidden');
    // Candidates, not verdicts (h4fp.6): the root has no companion-authored
    // meaning, so its machine-drafted summary is explicitly marked unreviewed,
    // and meaning-less siblings carry the compact marker too.
    expect(formatted).toContain('unreviewed: machine-drafted summary');
    expect(formatted).toContain('[unreviewed]');
  });

  it('returns the same null outcome for missing and inaccessible exact ids', async () => {
    const store = await makeStore();
    const sessionReader = sessionEntryReader([]);
    const search = vi.spyOn(sessionReader, 'getEntriesBefore');
    const access = {
      channelId: CURRENT_CHANNEL,
      trustLevel: 'known' as const,
      channelDisclosure: { channelPrivacy: 'private' as const, broadcast: false },
      siblingLimit: 10,
    };

    expect(await retrieveEpisodeDrilldown(store, sessionReader, {
      ...access,
      episodeId: 'missing',
    })).toBeNull();
    expect(await retrieveEpisodeDrilldown(store, sessionReader, {
      ...access,
      episodeId: 'arc-hidden',
    })).toBeNull();
    expect(search).not.toHaveBeenCalled();
  });

  it('withholds arc siblings whose relationship provenance is quarantined', async () => {
    const store = await makeStore();
    await store.createCompanionAuthoredEpisode({
      ...episode('arc-quarantined', '2026-07-18T10:08:00.000Z', { span: false }),
      threadId: 'thread:quarantined-arc-only',
    });
    await store.writeEpisodeArc({
      sourceEpisodeId: 'root',
      targetEpisodeId: 'arc-quarantined',
      arcKind: 'continuation',
      salience: 0.8,
      confidence: 0.9,
      themes: ['shared topic'],
      spanRefs: [],
      artifactRefs: [],
      provenanceRefs: [{ kind: 'session', refId: 'session:quarantined-arc' }],
    });

    const result = await retrieveEpisodeDrilldown(store, sessionEntryReader([]), {
      episodeId: 'root',
      channelId: CURRENT_CHANNEL,
      trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false },
      siblingLimit: 10,
      sessionQuarantineFilter: {
        isSessionRetiredOrQuarantined: id => id === 'session:quarantined-arc',
      },
    });

    expect(result?.arcSiblings.map(sibling => sibling.episode.id)).toEqual(['arc-visible']);
  });

  it('degrades a compacted/rolled-out span to metadata-only instead of erroring the drill-down', async () => {
    const store = await makeStore();

    // Only the start boundary survives in the current session (the source was
    // rolled out / compacted), so the end boundary cannot be resolved.
    const sessionReader = sessionEntryReader([entry(2, 'user', 'Only one boundary.', turnId(2))]);
    const result = await retrieveEpisodeDrilldown(store, sessionReader, {
      episodeId: 'root',
      channelId: CURRENT_CHANNEL,
      trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false },
      siblingLimit: 10,
    });

    expect(result).not.toBeNull();
    expect(result?.spans).toHaveLength(1);
    expect(result?.spans[0].unavailable).toBe('compacted');
    expect(result?.spans[0].turns).toEqual([]);

    const formatted = formatEpisodeDrilldown(result!);
    // Episode metadata still renders; the raw turn does not.
    expect(formatted).toContain('Episode: Episode root (root)');
    expect(formatted).toContain('verbatim turns unavailable: source session was compacted or rolled out');
    expect(formatted).not.toContain('Only one boundary.');
  });

  it('withholds verbatim turns for a cross-channel contact-match episode the viewer did not participate in', async () => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => NOW },
    );
    // The episode lives in a protected room the viewer is NOT in, but the viewer
    // is a participant contact and trusted, so it is visible cross-channel.
    await store.createCompanionAuthoredEpisode(episode('shared-cross-channel', '2026-07-18T10:00:00.000Z', {
      channelId: 'api:protected-room',
      participantContactIds: ['contact:viewer', 'contact:protected'],
    }));

    // The session holds the source turns from the FOREIGN channel — turns the
    // viewer (in CURRENT_CHANNEL) never saw.
    const foreignEntry = (id: number, role: 'user' | 'assistant', content: string, turn: TurnID): SessionEntry => ({
      ...entry(id, role, content, turn),
      channelId: 'api:protected-room',
    });
    const sessionReader = sessionEntryReader([
      foreignEntry(2, 'user', 'Secret turn from the protected room.', turnId(2)),
      foreignEntry(3, 'assistant', 'Secret reply from the protected room.', turnId(3)),
    ]);

    const result = await retrieveEpisodeDrilldown(store, sessionReader, {
      episodeId: 'shared-cross-channel',
      channelId: CURRENT_CHANNEL,
      trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false },
      canonicalContactId: 'contact:viewer',
      siblingLimit: 10,
    });

    // Episode is visible (contact-match), but the verbatim turns are withheld.
    expect(result).not.toBeNull();
    expect(result?.spans[0].unavailable).toBe('cross_channel');
    expect(result?.spans[0].turns).toEqual([]);

    const formatted = formatEpisodeDrilldown(result!);
    expect(formatted).toContain('Episode: Episode shared-cross-channel (shared-cross-channel)');
    expect(formatted).toContain('verbatim turns unavailable: span belongs to another channel');
    expect(formatted).not.toContain('Secret turn from the protected room.');
    expect(formatted).not.toContain('Secret reply from the protected room.');
  });

  it.each([
    { lived: 'in the person\'s other own channel', inSession: 'today', turns: ['A turn there.', 'And its answer.'] },
    { lived: 'there before the owner reset it', inSession: 'earlier', turns: [] },
  ])('expands the turns said $lived: $turns', async ({ inSession, turns }) => {
    const store = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => NOW },
    );
    const messages = '900100200300400500';
    const today = `${messages}:session:20260701T090000Z-aaaaaaaa`;
    const channelId = inSession === 'today' ? today : messages;
    await store.createCompanionAuthoredEpisode(episode('elsewhere', '2026-07-18T10:00:00.000Z', { channelId }));

    const result = await retrieveEpisodeDrilldown(store, sessionEntryReader([
      { ...entry(2, 'user', 'A turn there.', turnId(2)), channelId },
      { ...entry(3, 'assistant', 'And its answer.', turnId(3)), channelId },
    ]), {
      episodeId: 'elsewhere',
      channelId: CURRENT_CHANNEL,
      audienceChannelId: undefined,
      ownConversation: [
        { channelId: CURRENT_CHANNEL, sessionIds: [CURRENT_CHANNEL] },
        { channelId: messages, sessionIds: [today] },
      ],
      trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false },
      canonicalContactId: 'contact:current',
      siblingLimit: 10,
    });

    expect(result?.spans.flatMap(span => span.turns.map(turn => turn.content))).toEqual(turns);
  });

  it('reads a recent episode the same way in a ten times longer conversation', async () => {
    const [short, long] = await Promise.all([1_000, 10_000].map(async (lineCount) => {
      const newest = Array.from({ length: lineCount }, (_unused, index) => {
        const id = index + 1;
        return entry(id, id % 2 === 1 ? 'user' : 'assistant', `line ${String(lineCount - id)}`, turnId(Math.ceil(id / 2)));
      });
      const sessionReader = sessionEntryReader(newest);
      let linesHandedOut = 0;
      const counted = <Args extends unknown[]>(read: (...args: Args) => SessionEntry[]) => (...args: Args) => {
        const lines = read(...args);
        linesHandedOut += lines.length;
        return lines;
      };
      const store = new PostgresEpisodicStore(new FakeEpisodicPool() as unknown as Pool, { now: () => NOW });
      await store.createCompanionAuthoredEpisode({
        ...episode('recent', '2026-07-18T10:00:00.000Z'),
        spanRefs: [{
          spanId: 'span-recent',
          sessionId: SESSION_ID,
          startTurnId: turnId(lineCount / 2 - 40),
          endTurnId: turnId(lineCount / 2 - 38),
        }],
      });

      const result = await retrieveEpisodeDrilldown(store, {
        getEntriesBefore: counted(sessionReader.getEntriesBefore),
        getEntriesInRange: counted(sessionReader.getEntriesInRange),
      }, {
        episodeId: 'recent',
        channelId: CURRENT_CHANNEL,
        audienceChannelId: undefined,
        trustLevel: 'trusted',
        channelDisclosure: { channelPrivacy: 'private', broadcast: false },
        siblingLimit: 10,
      });
      return { linesHandedOut, turns: result?.spans[0]?.turns.map(turn => turn.content) };
    }));

    expect(short?.turns).toEqual(['line 81', 'line 80', 'line 79', 'line 78', 'line 77', 'line 76']);
    expect(long).toEqual(short);
  });

  it('shows the same words as a read of the whole conversation for random spans', async () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = randomSource(seed);
      const lineCount = 1 + random(1_200);
      // Turns that run at the same time stand between each other's lines.
      const running = [1, 2, 3].map(index => turnId(index));
      let turnCount = running.length;
      const lines = Array.from({ length: lineCount }, (_unused, index): SessionEntry => {
        const id = index + 1;
        const lane = random(running.length);
        if (random(4) === 0) running[lane] = turnId(turnCount += 1);
        const line = entry(id, random(2) === 0 ? 'user' : 'assistant', `line ${String(id)}`, running[lane]!);
        if (random(10) === 0) return { ...line, metadata: 'written before turns had ids' };
        return random(6) === 0 ? { ...line, role: 'system' } : line;
      });
      const spans = Array.from({ length: 1 + random(4) }, () => {
        const start = 1 + random(turnCount + 1);
        return [start, start + random(12) - 1].map(turn => (
          random(8) === 0 ? resolveEpisodeSessionEntryTurnId(lines[random(lineCount)]!) : turnId(turn)
        )) as [string, string];
      });
      const store = new PostgresEpisodicStore(new FakeEpisodicPool() as unknown as Pool, { now: () => NOW });
      await store.createCompanionAuthoredEpisode({
        ...episode('random', '2026-07-18T10:00:00.000Z'),
        spanRefs: spans.map(([startTurnId, endTurnId], index) => ({
          spanId: `span-${String(index)}`, sessionId: SESSION_ID, startTurnId, endTurnId,
        })),
      });

      const result = await retrieveEpisodeDrilldown(store, sessionEntryReader(lines), {
        episodeId: 'random',
        channelId: CURRENT_CHANNEL,
        audienceChannelId: undefined,
        trustLevel: 'trusted',
        channelDisclosure: { channelPrivacy: 'private', broadcast: false },
        siblingLimit: 10,
      });

      expect(result?.spans.map(span => span.unavailable ?? span.turns.map(turn => turn.content)), `seed ${String(seed)}`)
        .toEqual(spans.map(([startTurnId, endTurnId]) => spanByDefinition(lines, startTurnId, endTurnId)));
    }
  });
});
