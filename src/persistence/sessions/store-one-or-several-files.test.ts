import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CogSecEventStore } from '../../core/cogsec/events.js';
import { CogSecForensicArchive } from '../../core/cogsec/forensic-archive.js';
import { buildCompactionSourceHashTag } from '../../core/session/compaction-audit.js';
import { buildSessionMetadataWithIcpCorrelation } from '../../core/session/icp-correlation-metadata.js';
import type { IcpDeliveryObservation } from '../../core/session/icp-delivery-recovery.js';
import { makeGroupChatConfig } from '../../core/session/group-chat-harness/fixtures.js';
import { CHANNEL, correlation, PEER, recoveryResponse } from '../../core/session/icp-recovery.test-fixtures.js';
import { SessionManager } from '../../core/session/manager.js';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { EpisodicStorePort } from '../../faculties/memory/episodic/store-port.js';
import { retrieveEpisodeDrilldown } from '../../faculties/memory/retrieval/episode-drilldown.js';
import type { TurnID } from '../../shared/contracts/runtime.js';
import { randomSource } from '../../test-support/random-source.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import { resolveCogSecEventsPath, resolveCogSecForensicArchiveDir } from '../layout.js';
import { createKeyringIntegrityProvider } from './store-primitives.js';
import { L0_SESSION_FILE_MAX_BYTES, SessionStore } from './store.js';
import { makeRolledFilePath } from './store/channel-filenames.js';

const FIRST_SEED = 1;
const SEEDS = 12;
const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };
const START = Date.UTC(2026, 6, 18, 10);
const roots: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
});

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Random = (below: number) => number;

/** One conversation as an agent has it open. The same is written to two of them: one keeps a single file. */
interface Side {
  readonly directory: string;
  readonly store: SessionStore;
  readonly manager: SessionManager;
  /** The next question finds the newest file full. */
  isFull: boolean;
}

function openSide(directory: string, linesCheckedAhead: number): Side {
  const files = createFilesystemSessionArchivePort();
  const store = new SessionStore(join(directory, 'sessions'), {
    integrityProvider: {
      ...createKeyringIntegrityProvider(KEYRING)!,
      verifyAhead: (lines, from) => Math.min(lines.length, from + linesCheckedAhead),
    },
    sessionArchivePort: {
      ...files,
      archiveByteLength: archive => (side.isFull ? L0_SESSION_FILE_MAX_BYTES : files.archiveByteLength(archive)),
    },
  });
  const side: Side = {
    directory,
    store,
    manager: new SessionManager(store, makeGroupChatConfig(directory, {
      companionDataDir: directory,
      modelRoster: { chat: { model: 'test-model', provider: 'test', maxTokens: 16_384, contextWindow: 128_000 } },
    })),
    isFull: false,
  };
  return side;
}

function filePaths(side: Side): string[] {
  const sessions = join(side.directory, 'sessions');
  return readdirSync(sessions)
    .filter(name => name.endsWith('.jsonl') && !name.startsWith('_'))
    .sort((left, right) => left.length - right.length || left.localeCompare(right))
    .map(name => join(sessions, name));
}

function readLines(filePath: string): string[] {
  return readFileSync(filePath, 'utf8').split('\n').filter(line => line.length > 0);
}

let changesByHand = 0;

function writeLines(filePath: string, lines: readonly string[]): void {
  writeFileSync(filePath, lines.map(line => `${line}\n`).join(''));
  // The store knows a changed file by its times, and two writes can fall into the same tick of the clock.
  changesByHand += 1;
  utimesSync(filePath, changesByHand, changesByHand);
}

function allLines(side: Side): string[] {
  return filePaths(side).flatMap(readLines);
}

/** Puts other lines in the place of one, in whichever file it is. */
function changeLine(side: Side, index: number, change: (line: string) => string[]): void {
  let before = 0;
  for (const filePath of filePaths(side)) {
    const lines = readLines(filePath);
    const position = index - before;
    if (position < lines.length) {
      writeLines(filePath, [...lines.slice(0, position), ...change(lines[position]!), ...lines.slice(position + 1)]);
      return;
    }
    before += lines.length;
  }
}

/** Moves the last lines of the newest file into another one, wherever that is in a turn. */
function cutNewestFile(side: Side, random: Random): void {
  const paths = filePaths(side);
  const newest = paths.at(-1);
  if (!newest) return;
  const lines = readLines(newest);
  const cut = random(lines.length + 1);
  if (cut === 0) return;
  writeLines(newest, lines.slice(0, cut));
  writeLines(makeRolledFilePath(paths[0]!, paths.length + 1), lines.slice(cut));
}

function turnIdFor(turn: number): TurnID {
  return `01900000-0000-7000-8000-${String(turn).padStart(12, '0')}` as TurnID;
}

function sourceIdFor(turn: number): string {
  return `message-${String(turn)}`;
}

function turnFor(turn: number) {
  return { turnId: turnIdFor(turn), requestId: sourceIdFor(turn), sourceMessageId: sourceIdFor(turn) };
}

function responseIn(turn: number) {
  const icpCorrelation = { ...correlation, turnId: turnIdFor(turn), requestId: sourceIdFor(turn), messageId: sourceIdFor(turn) };
  return {
    ...recoveryResponse,
    content: `reply ${String(turn)}`,
    metadata: { ...recoveryResponse.metadata, turnId: turnIdFor(turn), requestId: sourceIdFor(turn), icpCorrelation },
  };
}

/** What was written so far, as far as the next steps need it. */
interface Talk {
  readonly isLarge: boolean;
  readonly isDamaged: boolean;
  turn: number;
  repliesIn: number[];
  cases: number;
}

type Step = (side: Side) => unknown;

/** Asks both conversations: a question changes what a conversation remembers. */
function askBoth<T>(sides: readonly [Side, Side], question: (store: SessionStore) => T): T {
  question(sides[1].store);
  return question(sides[0].store);
}

function delivery(random: Random, turn: number): IcpDeliveryObservation {
  const about = { channelId: CHANNEL, sourceMessageId: sourceIdFor(turn), recoveryResponse: responseIn(turn) };
  const kind = random(5);
  if (kind === 0) return { ...about, status: 'prepared' };
  if (kind === 1) return { ...about, status: 'failed', error: 'peer unavailable' };
  return {
    ...about,
    status: 'delivered',
    gatewayMessageId: `gateway-${String(turn)}`,
    ...(kind === 2 ? { turnCompleted: true as const } : {}),
  };
}

function drawWrite(random: Random, talk: Talk, sides: readonly [Side, Side]): Step {
  const { turn } = talk;
  const lineCount = askBoth(sides, store => store.getLastEntry(CHANNEL))?.id ?? 0;
  const text = (words: string): string => (talk.isLarge && random(3) === 0 ? `${words} ${'x'.repeat(30_000)}` : words);
  const kind = lineCount === 0 ? 0 : random(24);
  if (kind < 5) {
    talk.turn += 1;
    const words = text(`question ${String(talk.turn)}`);
    return side => side.manager.recordUserMessage(CHANNEL, words, PEER, 'Peer', true, undefined, turnFor(turn + 1));
  }
  if (kind < 8) {
    return (side) => {
      for (const [role, content] of [['assistant', ''], ['tool', 'a result']] as const) {
        side.store.append({
          channelId: CHANNEL,
          role,
          content,
          timestamp: Date.now(),
          discordMessageId: `${role}-${sourceIdFor(turn)}`,
          metadata: buildSessionMetadataWithTurn(undefined, { ...turnFor(turn), role }),
        });
      }
    };
  }
  if (kind < 10) {
    const words = text(`answer ${String(turn)}`);
    return side => side.manager.recordAssistantMessage(CHANNEL, words, PEER, true, undefined, turnFor(turn));
  }
  if (kind < 13) {
    talk.repliesIn.push(turn);
    const response = responseIn(turn);
    const metadata = buildSessionMetadataWithIcpCorrelation(
      undefined,
      response.metadata.icpCorrelation,
      { deliveryStatus: 'pending', recoveryResponse: response },
    );
    return side => side.manager.recordAssistantMessage(
      CHANNEL, response.content, PEER, true, undefined, { ...turnFor(turn), metadata },
    );
  }
  if (kind < 17 && talk.repliesIn.length > 0) {
    const observation = delivery(random, talk.repliesIn.at(-1 - random(Math.min(4, talk.repliesIn.length)))!);
    if (random(4) > 0) return side => side.manager.recordIcpDeliveryObservation(observation);
    const { recoveryResponse: _response, ...short } = observation;
    const note = JSON.stringify({ schemaVersion: 1, kind: 'icp_delivery', ...short });
    const stored = random(8) === 0 ? note.slice(0, -5) : note;
    return side => side.manager.appendSystemNote(CHANNEL, stored, 'icp_delivery');
  }
  if (kind === 17) {
    const coveredUpTo = Math.max(1, lineCount - random(12));
    const coveredFrom = Math.max(1, coveredUpTo - random(20));
    const covered = askBoth(sides, store => store.getEntriesInRange(CHANNEL, coveredFrom, coveredUpTo));
    const summary = `summary up to ${String(coveredUpTo)}\n${buildCompactionSourceHashTag(covered)}`;
    return side => side.store.insertCompaction(CHANNEL, summary, coveredUpTo);
  }
  if (kind === 18) {
    const coveredUpTo = random(lineCount + 1);
    return side => side.store.insertExtractionMarker(CHANNEL, coveredUpTo);
  }
  if (kind === 19) {
    const target = turnIdFor(1 + random(turn));
    return side => side.store.redactTurn(CHANNEL, target);
  }
  if (kind === 20) {
    const target = turnIdFor(1 + random(turn));
    return side => side.store.restoreTurn(CHANNEL, target);
  }
  // Sealing signs every line anew, also a doubled one, and then two valid lines have the same id.
  if (kind === 21 && !talk.isDamaged) {
    talk.cases += 1;
    const caseId = `cogsec_20260718T100000Z_case${String(talk.cases)}`;
    const messageIds = [1 + random(lineCount)];
    return async (side) => {
      const eventStore = new CogSecEventStore(resolveCogSecEventsPath(side.directory));
      eventStore.createEvent({
        caseId,
        type: 'content_poisoning',
        severity: 'high',
        sourceChannelId: CHANNEL,
        safeAgentSummary: 'sealed',
      });
      const { sealedForensicPayloadRef: _ref, sealedForensicPayloadHash: _hash, ...result } = await side.store
        .applyCogSecTombstones({
          channelId: CHANNEL,
          caseId,
          eventStore,
          forensicArchive: new CogSecForensicArchive(resolveCogSecForensicArchiveDir(side.directory)),
          messageIds,
        });
      return result;
    };
  }
  if (kind === 22) return side => side.store.markGracefulShutdownForActiveChannels(Date.now());
  return side => side.manager.appendContextSystemNote(CHANNEL, 'a note of the runtime');
}

/** Every reader of a conversation, each asked something at random. */
function drawLooks(random: Random, talk: Talk, sides: readonly [Side, Side]): Array<[string, Step]> {
  const newest = askBoth(sides, store => store.getLastEntry(CHANNEL))?.id ?? 0;
  const someId = (): number => 1 + random(newest + 2);
  const count = (): number => 1 + random(random(3) === 0 ? 300 : 30);
  const someTurn = (): number => 1 + random(talk.turn + 1);
  const since = (): number | undefined => (random(2) === 0 ? undefined : START + random(newest + 1) * 60_000);
  const [length, page, before, start, end, limit, stop] = [count(), count(), someId(), someId(), someId(), count(), since()];
  const [source, sinceMs, turn, first, last] = [sourceIdFor(someTurn()), since(), turnIdFor(someTurn()), someTurn(), someTurn()];
  const at = new Date(START).toISOString();
  const episodes = {
    getEpisode: async () => ({
      schemaVersion: 1, id: 'episode', title: 'A day', landmark: 'A walk', startedAt: at, endedAt: at, createdAt: at, updatedAt: at,
      channelId: CHANNEL, participantContactIds: ['contact'], salience: { score: 0.7 }, affect: { labels: ['calm'] }, themes: ['walks'],
      spanRefs: [{
        spanId: 'span', channelId: CHANNEL, sessionId: CHANNEL,
        startTurnId: turnIdFor(Math.min(first, last)), endTurnId: turnIdFor(Math.max(first, last)),
      }],
      artifactRefs: [], provenanceRefs: [],
    }),
    getEpisodesByIds: async () => [],
    listEpisodeArcsForEpisode: async () => [],
    searchByThread: async () => [],
  } as unknown as EpisodicStorePort;
  return [
    ['newest line', ({ store }) => store.getLastEntry(CHANNEL)],
    [`newest ${String(length)}`, ({ store }) => store.getRecent(CHANNEL, length)],
    ['whole conversation', ({ store }) => store.getRecent(CHANNEL, Number.MAX_SAFE_INTEGER)],
    [`page of ${String(page)} before ${String(before)}`, ({ store }) => store.getEntriesBefore(CHANNEL, before, page)],
    [`page of ${String(page)} before ${String(before)}, read with pauses`, ({ store }) => store.getEntriesBeforeAsync(CHANNEL, before, page)],
    [`range ${String(start)} to ${String(end)}`, ({ store }) => store.getEntriesInRange(CHANNEL, start, end)],
    [`range ${String(start)} to the newest`, ({ store }) => store.getEntriesInRange(CHANNEL, start, newest)],
    [`range ${String(start)} without an end`, ({ store }) => store.getEntriesInRange(CHANNEL, start, Number.MAX_SAFE_INTEGER)],
    [`${String(limit)} questions since ${String(stop)}`, ({ store }) => store.findLatestEntries(
      CHANNEL, entry => entry.role === 'user', limit, stop === undefined ? {} : { stopBeforeTimestamp: stop },
    )],
    [`platform ids in the newest ${String(length)}`, ({ store }) => store.getRecentDiscordMessageIds(CHANNEL, length)],
    ['summaries', ({ store }) => store.getCompactionSummaries(CHANNEL)],
    ['count', ({ store }) => store.count(CHANNEL)],
    ['activity', ({ store }) => store.getSessionActivity(CHANNEL)],
    ['privacy', ({ store }) => store.getSessionStoredPrivacy(CHANNEL)],
    ['state after a reload', ({ store }) => store.reloadChannelFromDisk(CHANNEL)],
    ['list', ({ store }) => [store.listChannels(), store.listSessionsByRecentActivity(), store.getLatestSessionByTimestamp()]],
    ['work left by a crash', ({ store }) => [store.getUncleanShutdownChannels(), store.getCrashRecoveryExtractionCandidates()]],
    [`withdrawn ${turn}`, ({ store }) => store.isJournalTurnTombstoned(CHANNEL, turn)],
    [`messages for a prompt (${String(length)})`, ({ manager }) => manager.getRecentMessages(CHANNEL, length)],
    [`window of a job (${String(length)} up to ${String(before)})`, ({ manager }) => (
      manager.getRecentMessagesAtOrBefore(CHANNEL, before, length)
    )],
    ['context of a turn', ({ manager }) => manager.captureTurnSessionContext({
      channelId: CHANNEL, channelMeta: { isDirectMessage: true },
    })],
    [`question ${source}`, ({ manager }) => manager.findRecordedCompanionSourceMessage(CHANNEL, source)],
    [`stored ${source}`, ({ manager }) => manager.hasRecordedSourceMessage(CHANNEL, source)],
    [`reply to ${source} since ${String(sinceMs)}`, ({ manager }) => manager.findRecordedIcpInitiation(CHANNEL, source, sinceMs)],
    [`delivery of ${source} since ${String(sinceMs)}`, ({ manager }) => manager.findIcpDeliveryObservation(CHANNEL, source, sinceMs)],
    [`words of the turns ${String(first)} to ${String(last)}`, async ({ store }) => (await retrieveEpisodeDrilldown(episodes, store, {
      episodeId: 'episode', channelId: CHANNEL, audienceChannelId: undefined, trustLevel: 'trusted',
      channelDisclosure: { channelPrivacy: 'private', broadcast: false }, siblingLimit: 5,
    }))?.spans],
  ];
}

async function resultOf(step: Step, side: Side): Promise<unknown> {
  try {
    return { value: await step(side) };
  } catch (error) {
    // A refusal names the file, which is another one on each side.
    return { error: String(error).replaceAll(side.directory, '').replace(/[\w-]+(\.segment-\d+)?\.jsonl/gu, 'a file') };
  }
}

const damages: ReadonlyArray<(line: string) => string[]> = [
  line => [line.replace(/"(content|summary)":"/u, '"$1":"changed ')],
  line => [line.slice(0, -9)],
  line => [line.replace(/"_hmac":"[0-9a-f]{8}/u, '"_hmac":"00000000')],
  line => [line, line],
  () => [],
];

describe('one conversation in one file and in several', () => {
  it.each(
    Array.from({ length: SEEDS }, (_, index) => FIRST_SEED + index),
  )('gives the same answer to every question (seed %i)', async (seed) => {
    const random = randomSource(seed * 7_919);
    const root = mkdtempSync(join(tmpdir(), 'psfn-one-or-several-'));
    roots.push(root);
    const ahead = 1 + random(9);
    let [one, several] = ['one', 'several'].map((name) => {
      mkdirSync(join(root, name, 'sessions'), { recursive: true });
      return openSide(join(root, name), ahead);
    }) as [Side, Side];
    const talk: Talk = { isLarge: random(4) === 0, isDamaged: random(3) === 0, turn: 0, repliesIn: [], cases: 0 };
    vi.setSystemTime(START);
    const expectSame = async (name: string, step: Step, sides: readonly [Side, Side]): Promise<void> => {
      const [expected, actual] = [await resultOf(step, sides[0]), await resultOf(step, sides[1])];
      expect(actual, `line ${String(allLines(one).length)}, ${name}`).toEqual(expected);
    };

    const steps = 15 + random(70);
    for (let step = 0; step < steps; step += 1) {
      vi.setSystemTime(START + (step + 1) * 60_000);
      several.isFull = random(6) === 0;
      const write = drawWrite(random, talk, [one, several]);
      // Sometimes another process writes while these have the conversation open.
      const isWrittenElsewhere = random(8) === 0;
      const writers: [Side, Side] = isWrittenElsewhere
        ? [openSide(one.directory, ahead), openSide(several.directory, ahead)]
        : [one, several];
      writers[1].isFull = several.isFull;
      await expectSame('write', write, writers);
      several.isFull = false;
      if (random(10) === 0) {
        cutNewestFile(several, random);
        // Both conversations are read again, and are in the list with their files, as after a start.
        for (const side of [one, several]) {
          for (const path of filePaths(side)) writeLines(path, readLines(path));
          openSide(side.directory, ahead);
        }
      }
      if (talk.isDamaged && random(15) === 0) {
        const position = random(allLines(one).length);
        const damage = damages[random(damages.length)]!;
        for (const side of [one, several]) changeLine(side, position, damage);
      }
      expect(allLines(several), `the lines after step ${String(step)}`).toEqual(allLines(one));
      if (random(12) === 0) [one, several] = [openSide(one.directory, ahead), openSide(several.directory, ahead)];
      const looks = drawLooks(random, talk, [one, several]);
      for (let look = random(4); look > 0; look -= 1) {
        await expectSame(...looks[random(looks.length)]!, [one, several]);
      }
    }
    for (const [name, look] of drawLooks(random, talk, [one, several])) {
      await expectSame(name, look, [one, several]);
      await expectSame(`${name}, after a start`, look, [openSide(one.directory, ahead), openSide(several.directory, ahead)]);
    }
  });
});
