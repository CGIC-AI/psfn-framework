import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { createTurnId, type TurnID } from '../../core/turns/id.js';
import { createInMemoryTurnRecordStore } from '../../test-support/in-memory-turn-record-rows.js';
import { fileCalls } from '../../test-support/recorded-file-calls.js';
import { CHANNEL_INDEX_FILENAME, type ChannelIndexEntry } from './store-primitives.js';
import { SessionStore } from './store.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const room = (index: number): string => `api:room-${index}`;

function say(store: SessionStore, channelId: string, content: string, timestamp: number): void {
  store.append({ channelId, role: 'user', content, timestamp });
}

/** A line as another process adds it that comes no further than the file. */
function sayWithoutTheList(filePath: string, channelId: string, id: number, content: string, timestamp: number): void {
  appendFileSync(filePath, `${JSON.stringify({ type: 'message', id, channelId, role: 'user', content, timestamp })}\n`);
}

function openFolder(conversations: number) {
  const dir = mkdtempSync(join(tmpdir(), 'psfn-list-questions-'));
  roots.push(dir);
  const other = new SessionStore(dir);
  for (let index = 0; index < conversations; index += 1) say(other, room(index), `hello from ${index}`, 1_000 + index);
  const listPath = join(dir, CHANNEL_INDEX_FILENAME);
  const readList = (): Record<string, ChannelIndexEntry> => (
    (JSON.parse(readFileSync(listPath, 'utf8')) as { channels: Record<string, ChannelIndexEntry> }).channels
  );
  return {
    dir,
    listPath,
    other,
    store: new SessionStore(dir),
    readList,
    writeList(channels: Record<string, ChannelIndexEntry>): void {
      writeFileSync(listPath, JSON.stringify({ version: 5, channels }));
    },
    fileOf: (sessionId: string) => join(dir, readList()[sessionId]!.filename),
  };
}

/** What was opened and listed in the folder of the saved conversations since the last `clear`. */
function countCalls(): { journals: number; list: number; listings: number } {
  return {
    journals: fileCalls.opened.filter(path => path.endsWith('.jsonl')).length,
    list: fileCalls.opened.filter(path => path.endsWith(CHANNEL_INDEX_FILENAME)).length,
    listings: fileCalls.listed.length,
  };
}

function callsOf(step: () => void): ReturnType<typeof countCalls> {
  fileCalls.clear();
  step();
  return countCalls();
}

const QUESTIONS: Array<[string, (store: SessionStore) => unknown]> = [
  ['the latest conversations', store => store.listSessionsByRecentActivity(5)],
  ['the last conversation', store => store.getLatestSessionByTimestamp()],
  ['all channels', store => store.listChannels()],
  ['the conversations without a clean end', store => store.getUncleanShutdownChannels()],
];

describe('a question about all conversations', () => {
  it.each(QUESTIONS)('costs one listing and no file, however many there are: %s', (_name, ask) => {
    for (const conversations of [2, 30]) {
      const { store } = openFolder(conversations);
      expect(callsOf(() => { ask(store); })).toEqual({ journals: 0, list: 0, listings: 1 });
    }
  });

  it('opens only the conversations that got a line since the last question', () => {
    for (const conversations of [20, 40]) {
      for (const changed of [1, 10]) {
        const { store, other } = openFolder(conversations);
        for (let index = 0; index < changed; index += 1) say(other, room(index), 'something new', 5_000 + index);

        expect(callsOf(() => { store.listSessionsByRecentActivity(5); })).toEqual({ journals: changed, list: 1, listings: 1 });
        expect(callsOf(() => { store.listChannels(); })).toEqual({ journals: 0, list: 0, listings: 1 });
        expect(store.getLatestSessionByTimestamp()?.sessionId).toBe(room(changed - 1));
      }
    }
  });

  it('opens each saved conversation once at a start, and lists the folder once for all of them', () => {
    const calls = [2, 30].map((conversations) => {
      const { dir } = openFolder(conversations);
      return callsOf(() => { new SessionStore(dir).getUncleanShutdownChannels(); });
    });
    // The other listings are a look for a rewrite that was cut off, and the question for unclean ends.
    expect(calls).toEqual([{ journals: 2, list: 1, listings: 3 }, { journals: 30, list: 1, listings: 3 }]);
  });

  it('writes the list once for everything it has to correct', () => {
    for (const changed of [1, 10]) {
      const { store, fileOf, readList } = openFolder(20);
      for (let index = 0; index < changed; index += 1) {
        sayWithoutTheList(fileOf(room(index)), room(index), 2, 'said beside the list', 5_000 + index);
      }

      // Under the lock the file is read once more, and what was read is compared with the files.
      expect(callsOf(() => { store.listChannels(); }).list).toBe(1);
      expect(Object.values(readList()).filter(entry => entry.maxId === 2)).toHaveLength(changed);
    }
  });
});

describe('the answers about all conversations', () => {
  it('count what another process wrote beside the list', () => {
    const { store, fileOf } = openFolder(3);
    sayWithoutTheList(fileOf(room(0)), room(0), 2, 'said beside the list', 9_000);

    expect(store.listChannels().map(channel => channel.messageCount)).toEqual([2, 1, 1]);
    expect(store.getLatestSessionByTimestamp()).toMatchObject({ sessionId: room(0), timestamp: 9_000 });
  });

  it('let a stop mark every conversation without a clean end, also those nobody has asked about', () => {
    const { store, other, dir } = openFolder(3);
    expect(other.markGracefulShutdownForActiveChannels(5_000)).toEqual([room(0), room(1), room(2)]);
    say(other, room(1), 'one more', 6_000);

    expect(store.markGracefulShutdownForActiveChannels(7_000)).toEqual([room(1)]);
    expect(new SessionStore(dir).getUncleanShutdownChannels()).toEqual([]);
  });

  it('include a conversation without an entry, and go by the first line of a file, not by the list', () => {
    const { store, readList, writeList } = openFolder(3);
    const { [room(0)]: withoutEntry, [room(1)]: renamed, ...others } = readList();
    writeList({ ...others, [room(1)]: { ...renamed!, channelId: 'api:somebody-else' } });
    expect(store.count(room(2))).toBe(1);

    expect(store.listChannels()).toEqual([
      { sessionId: room(2), channelId: room(2), messageCount: 1 },
      { sessionId: room(0), channelId: room(0), messageCount: 1 },
      { sessionId: room(1), channelId: room(1), messageCount: 1 },
    ]);
    const { filename, messageCount, maxId, archiveFingerprint } = withoutEntry!;
    expect(readList()[room(0)]).toMatchObject({ filename, messageCount, maxId, archiveFingerprint });
  });

  it('follow a file that was renamed or replaced', () => {
    const { dir, store, fileOf } = openFolder(2);
    store.listChannels();
    renameSync(fileOf(room(0)), join(dir, '20260101_api-room-0_unknown_000001.jsonl'));
    // As a tool replaces a file: written beside it and put in its place.
    writeFileSync(join(dir, 'new-content'), `${JSON.stringify({
      type: 'message', id: 1, channelId: 'api:room-under-a-new-name', role: 'user', content: 'moved', timestamp: 9_000,
    })}\n`);
    renameSync(join(dir, 'new-content'), fileOf(room(1)));

    expect(store.listSessionsByRecentActivity().map(session => [session.sessionId, session.lastMessagePreview])).toEqual([
      ['api:room-under-a-new-name', 'moved'],
      [room(0), 'hello from 0'],
    ]);
    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['hello from 0']);
  });

  it('see a part of a conversation that somebody put there by hand', () => {
    const { store, fileOf } = openFolder(2);
    store.listChannels();
    const [line] = readFileSync(fileOf(room(0)), 'utf8').split('\n');
    writeFileSync(fileOf(room(0)).replace(/\.jsonl$/u, '.00001.jsonl'), `${line!}\n`);
    writeFileSync(fileOf(room(0)), `${JSON.stringify({
      type: 'message', id: 2, channelId: room(0), role: 'user', content: 'and more', timestamp: 9_000,
    })}\n`);

    expect(store.listChannels()[0]).toEqual({ sessionId: room(0), channelId: room(0), messageCount: 2 });
    expect(store.getLatestSessionByTimestamp()?.timestamp).toBe(9_000);
  });

  it('show what is left after a turn was withdrawn, also when the conversation has two files', async () => {
    const { dir, store } = openFolder(1);
    sayWithoutTheList(join(dir, '20260101_api-room-0_unknown_000001.jsonl'), room(0), 1, 'in the older file', 500);
    expect(store.listChannels()).toHaveLength(2);
    const turnId = createTurnId();
    store.append({
      channelId: room(0),
      role: 'user',
      content: 'taken back',
      timestamp: 2_000,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId, requestId: 'request-1', role: 'user', actorKind: 'human',
      }),
    });
    // From here on this process has all of the conversation in memory.
    await store.reloadChannelFromDisk(room(0));
    await store.redactTurn(room(0), turnId, { timestamp: 3_000 });

    for (const asked of [store, new SessionStore(dir)]) {
      expect(asked.listSessionsByRecentActivity().map(session => [session.messageCount, session.lastMessagePreview]))
        .toEqual([[1, 'hello from 0'], [1, 'in the older file']]);
    }
  });

  it('leave out a conversation whose files are gone, and keep the others when the list is gone too', () => {
    const { dir, store, listPath, fileOf, readList } = openFolder(3);
    rmSync(fileOf(room(1)));
    expect(store.listChannels().map(channel => channel.sessionId)).toEqual([room(0), room(2)]);
    expect(Object.keys(readList())).toEqual([room(0), room(2)]);

    rmSync(listPath);
    expect(store.listChannels().map(channel => channel.sessionId)).toEqual([room(0), room(2)]);
    expect(new SessionStore(dir).listChannels().map(channel => channel.sessionId)).toEqual([room(0), room(2)]);
    expect(readdirSync(dir).filter(name => name.endsWith('.jsonl'))).toHaveLength(2);
  });
});

describe('a stop', () => {
  function stopAfter(conversations: number, changed: number) {
    const { dir, other, listPath } = openFolder(conversations);
    other.markGracefulShutdownForActiveChannels(5_000);
    const store = new SessionStore(dir);
    store.listSessionsByRecentActivity();
    for (let index = 0; index < changed; index += 1) say(store, room(index), 'one more', 6_000 + index);
    const listBefore = readFileSync(listPath);
    let marked: string[] = [];
    const calls = callsOf(() => { marked = store.markGracefulShutdownForActiveChannels(9_000); });
    return { dir, listPath, listBefore, marked, calls };
  }

  it('asks only the conversations that got a line since their last mark', () => {
    expect(stopAfter(10, 0)).toMatchObject({ marked: [], calls: { journals: 0, list: 0, listings: 1 } });
    for (const changed of [0, 1, 10]) {
      const few = stopAfter(10, changed);
      const many = stopAfter(30, changed);
      expect(few.marked).toHaveLength(changed);
      expect(many.calls).toEqual(few.calls);
    }
  });

  it('writes the list once, however many conversations it marks', () => {
    // Whoever writes the list reads it once more under the lock.
    expect([1, 10].map(changed => stopAfter(10, changed).calls.list)).toEqual([1, 1]);
  });

  it('leaves the conversation in its newer file when the older one never got a mark', () => {
    const { dir, store } = openFolder(1);
    sayWithoutTheList(join(dir, '19691231_api-room-0_unknown_000001.jsonl'), room(0), 1, 'in the older file', 500);

    store.markGracefulShutdownForActiveChannels(9_000);

    const restarted = new SessionStore(dir);
    expect(restarted.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['hello from 0']);
    expect(restarted.getUncleanShutdownChannels()).toEqual([]);
  });

  it('is complete for the next start when the process ends before the list is written', () => {
    const { dir, listPath, listBefore, marked } = stopAfter(5, 3);
    writeFileSync(listPath, listBefore);

    const restarted = new SessionStore(dir);
    expect(marked).toHaveLength(3);
    expect(restarted.getUncleanShutdownChannels()).toEqual([]);
    expect(restarted.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['hello from 0', 'one more']);
  });
});

describe('a check of a window of turns', () => {
  /** A conversation with one message per turn, and the check of all of them. */
  async function openWindow(turns: number) {
    const folder = openFolder(2);
    const store = new SessionStore(folder.dir, {
      turnRecordStore: createInMemoryTurnRecordStore(folder.dir),
      turnRecordEligibilityFence: {
        withTurnRecordEligibilityFence: async (_key, operation) => operation(),
        withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
      },
    });
    const turnIds = Array.from({ length: turns }, () => createTurnId());
    for (const turnId of turnIds) await sayInTurn(store, turnId);
    const readWindow = (): SessionEntry[] => store.getRecent(room(0), turns);
    return {
      ...folder,
      turnIds,
      readWindow,
      check: (read = readWindow) => (
        store.withStableTurnRecordEligibilitySnapshot(room(0), turnIds, read, async entries => entries.length)
      ),
    };
  }

  async function sayInTurn(store: SessionStore, turnId: TurnID): Promise<void> {
    const requestId = `request-${turnId}`;
    const message = { role: 'user' as const, content: `said in ${turnId}`, timestamp: 2_000 };
    const id = store.append({
      ...message,
      channelId: room(0),
      metadata: buildSessionMetadataWithTurn(undefined, { turnId, requestId, role: 'user', actorKind: 'human' }),
    });
    await store.appendTurnRecord({
      schemaVersion: 1,
      turnId,
      requestId,
      channelId: room(0),
      channelType: 'api',
      startedAt: message.timestamp,
      completedAt: message.timestamp + 1,
      status: 'completed',
      userMessage: { ...message, sessionEntryId: id },
      toolCalls: [],
      extractedMemoryIds: [],
      concernDeltaRefs: [],
      contactDeltaRefs: [],
      versionPointers: { model: 'test-model', promptVersions: {} },
    });
  }

  it('looks at the conversation once, however many turns there are', async () => {
    const calls = [];
    for (const turns of [2, 30]) {
      const { check } = await openWindow(turns);
      await check();
      fileCalls.clear();
      expect(await check()).toBe(turns);
      calls.push(countCalls());
    }
    expect(calls[1]).toEqual(calls[0]);
  });

  it('refuses a turn that is withdrawn in a part somebody put there by hand', async () => {
    const { dir, listPath, fileOf, turnIds, readWindow, check } = await openWindow(3);
    const window = readWindow();
    expect(await check(() => window)).toBe(3);
    const [filePath, listBefore] = [fileOf(room(0)), readFileSync(listPath)];
    await new SessionStore(dir).redactTurn(room(0), turnIds[1]!, { timestamp: 3_000 });

    renameSync(filePath, filePath.replace(/\.jsonl$/u, '.00001.jsonl'));
    sayWithoutTheList(filePath, room(0), 6, 'and more', 4_000);
    writeFileSync(listPath, listBefore);

    await expect(check(() => window)).rejects.toThrow('duplicated, tombstoned, or belongs to another session');
  });
});
