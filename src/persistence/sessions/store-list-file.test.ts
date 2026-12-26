import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTurnId } from '../../core/turns/id.js';
import { fileCalls } from '../../test-support/recorded-file-calls.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import { CHANNEL_INDEX_FILENAME, type ChannelIndexEntry } from './store-primitives.js';
import {
  buildIndexEntryChain,
  deleteChannelIndexEntryIfUnchanged,
  fingerprintArchivePaths,
  loadChannelIndex,
  upsertChannelIndex,
} from './store/channel-index.js';
import { SessionStore } from './store.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const room = (index: number): string => `api:room-${index}`;

function say(store: SessionStore, channelId: string, content: string, timestamp: number): void {
  store.append({ channelId, role: 'user', content, timestamp });
}

async function sayAndTakeBack(store: SessionStore, channelId: string, timestamp: number): Promise<void> {
  const turnId = createTurnId();
  store.append({
    channelId,
    role: 'user',
    content: 'taken back',
    timestamp,
    metadata: JSON.stringify({ turn: { schemaVersion: 1, turnId, requestId: 'request-1', role: 'user' } }),
  });
  await store.redactTurn(channelId, turnId, { timestamp: timestamp + 1 });
}

/** A folder with some conversations and two processes that have it open. */
function openFolder(conversations = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'psfn-list-file-'));
  roots.push(dir);
  const other = new SessionStore(dir);
  for (let index = 0; index < conversations; index += 1) say(other, room(index), 'first', 1_000 + index);
  const listPath = join(dir, CHANNEL_INDEX_FILENAME);
  return {
    dir,
    listPath,
    other,
    store: new SessionStore(dir),
    readList(): Record<string, ChannelIndexEntry> {
      return (JSON.parse(readFileSync(listPath, 'utf8')) as { channels: Record<string, ChannelIndexEntry> }).channels;
    },
    journalNames: () => readdirSync(dir).filter(name => name.endsWith('.jsonl')),
    listReads(step: () => void): number {
      fileCalls.clear();
      step();
      return fileCalls.opened.filter(path => path === listPath).length;
    },
  };
}

/** What a turn asks about its own conversation, some of it again and again. */
function askAbout(store: SessionStore, channelId: string, times: number): void {
  for (let time = 0; time < times; time += 1) {
    store.getRecent(channelId, 20);
    store.getLastEntry(channelId);
    store.getEntriesInRange(channelId, 1, 100);
    store.count(channelId);
    store.getCompactionSummaries(channelId);
    store.getSessionActivity(channelId);
    store.getSessionStoredPrivacy(channelId);
    store.getJournalSessionGroup(channelId);
    store.isJournalTurnTombstoned(channelId, 'turn-that-nobody-withdrew');
  }
}

describe('reading the list of conversations', () => {
  it.each([2, 30])('reads the file again only after somebody wrote it (%i conversations)', (conversations) => {
    const { store, other, listReads } = openFolder(conversations);
    askAbout(store, room(0), 1);

    expect(listReads(() => { askAbout(store, room(0), 5); })).toBe(0);
    say(other, room(0), 'second', 5_000);
    expect(listReads(() => { askAbout(store, room(0), 5); })).toBe(1);
    expect(store.count(room(0))).toBe(2);
  });

  it.each([2, 30])('reads the file once to write a line into it (%i conversations)', (conversations) => {
    const { store, listReads } = openFolder(conversations);
    say(store, room(0), 'second', 5_000);

    expect(listReads(() => { say(store, room(0), 'third', 6_000); })).toBe(1);
    // What this process wrote itself it knows already.
    expect(listReads(() => { askAbout(store, room(0), 5); })).toBe(0);
  });
});

describe('several processes with the same list', () => {
  it('sees at once what another one wrote', () => {
    const { store, other } = openFolder();
    askAbout(store, room(0), 1);

    say(other, room(0), 'second', 5_000);
    say(other, 'api:new-room', 'first', 6_000);

    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['first', 'second']);
    expect(store.getRecent('api:new-room', 5).map(entry => entry.content)).toEqual(['first']);
    expect(store.getSessionActivity('api:new-room')?.lastActivityAt).toBe(6_000);
  });

  it('keeps what both of them wrote, however old the list in memory is', () => {
    const { store, other, readList } = openFolder();

    say(store, 'api:from-one', 'first', 5_000);
    say(other, 'api:from-the-other', 'first', 5_000);
    say(store, room(0), 'second', 6_000);
    say(other, room(1), 'second', 6_000);

    expect(Object.entries(readList()).map(([id, entry]) => [id, entry.maxId])).toEqual([
      [room(0), 2], [room(1), 2], ['api:from-one', 1], ['api:from-the-other', 1],
    ]);
  });

  it('forgets a conversation another one removed, and does not write it back', () => {
    const { dir, store, listPath, readList, journalNames } = openFolder();
    askAbout(store, room(0), 1);

    const latest = new Map<string, ChannelIndexEntry>();
    loadChannelIndex(listPath, latest);
    const removed = latest.get(room(0))!;
    for (const name of journalNames().filter(name => removed.filenames.includes(name))) rmSync(join(dir, name));
    expect(deleteChannelIndexEntryIfUnchanged(room(0), removed, listPath, latest)).toBe(true);

    expect(store.getRecent(room(0), 5)).toEqual([]);
    expect(Object.keys(readList())).toEqual([room(1)]);
    expect(store.listChannels().map(channel => channel.sessionId)).toEqual([room(1)]);
    say(store, room(1), 'second', 5_000);
    expect(Object.keys(readList())).toEqual([room(1)]);
  });

  it('goes on with the other file of a conversation when the newer one is taken away', () => {
    const { dir, store, listPath, journalNames } = openFolder(1);
    const [older] = journalNames();
    // A process without a list starts a second file.
    writeFileSync(join(dir, older!.replace(/_\d+\.jsonl$/, '_999999.jsonl')), `${JSON.stringify({
      type: 'message', id: 1, channelId: room(0), role: 'user', content: 'in the newer file', timestamp: 9_000,
    })}\n`);
    expect(store.listChannels()).toHaveLength(2);
    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['in the newer file']);

    rmSync(join(dir, journalNames().find(name => name !== older)!));

    expect(store.getRecent(room(0), 5)).toEqual([]);
    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['first']);
    expect(store.getSessionActivity(room(0))?.lastMessagePreview).toBe('first');
    expect(readFileSync(listPath, 'utf8')).toContain(older);
  });

  it('looks for a conversation once whose file is not where the list says', () => {
    const { dir, store, readList, journalNames } = openFolder(3);
    const fileOf = (index: number): string => join(dir, readList()[room(index)]!.filename);
    const [newer, renamed, removed] = [fileOf(0), fileOf(1), fileOf(2)];
    writeFileSync(join(dir, '19691231_api-room-0_unknown_000001.jsonl'), `${JSON.stringify({
      type: 'message', id: 1, channelId: room(0), role: 'user', content: 'in the older file', timestamp: 500,
    })}\n`);
    expect(store.listChannels()).toHaveLength(4);

    rmSync(newer);
    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['in the older file']);

    renameSync(renamed, renamed.replace(/_\d+\.jsonl$/, '_999999.jsonl'));
    say(store, room(1), 'second', 5_000);
    expect(store.getRecent(room(1), 5).map(entry => entry.content)).toEqual(['first', 'second']);

    rmSync(removed);
    expect(store.getRecent(room(2), 5)).toEqual([]);
    fileCalls.clear();
    expect(store.getRecent(room(2), 5)).toEqual([]);
    expect(fileCalls.opened).toEqual([]);
    expect(Object.keys(readList()).sort()).toEqual([room(0), room(1)]);
    expect(journalNames()).toHaveLength(2);
  });

  it('does not look again and again for the file of a channel that keeps its entry without one', () => {
    const { dir, store, readList } = openFolder(1);
    const [withoutFile, unknown] = ['internal:reflection:hourly', 'internal:reflection:daily'];
    say(store, withoutFile, 'first', 2_000);
    rmSync(join(dir, readList()[withoutFile]!.filename));
    const restarted = new SessionStore(dir);

    const [listings, listingsForUnknown] = [withoutFile, unknown].map((channelId) => {
      fileCalls.clear();
      askAbout(restarted, channelId, 1);
      return fileCalls.listed.length;
    });

    expect(Object.keys(readList())).toContain(withoutFile);
    expect(listings).toBe(listingsForUnknown);
  });

  it('asks the saved conversation when an older list was put back', () => {
    const { store, other, listPath } = openFolder();
    const older = readFileSync(listPath, 'utf8');
    say(other, room(0), 'second', 5_000);
    askAbout(store, room(0), 1);

    writeFileSync(listPath, older);

    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['first', 'second']);
    say(store, room(0), 'third', 6_000);
    expect(store.getLastEntry(room(0))?.id).toBe(3);
  });

  it('does not put a conversation back to where it was before another one wrote into it', async () => {
    const { dir, other, readList } = openFolder();
    const files = createFilesystemSessionArchivePort();
    const store = new SessionStore(dir, { sessionArchivePort: files });
    const lookAt = files.fingerprintArchive.bind(files);
    const read = vi.spyOn(files, 'readJournalFile');
    let hasArrived = false;
    // The line arrives when this process has read the file, found it unchanged,
    // and not yet written the list.
    vi.spyOn(files, 'fingerprintArchive').mockImplementation((archive) => {
      const seen = lookAt(archive);
      if (read.mock.calls.length > 0 && !hasArrived) {
        hasArrived = true;
        say(other, room(0), 'second', 5_000);
      }
      return seen;
    });

    await store.reloadChannelFromDisk(room(0));

    expect(readList()[room(0)]?.maxId).toBe(2);
  });

  it('keeps a conversation whose first line is written while the folder is looked through', () => {
    const { dir, listPath, readList } = openFolder(1);
    const filename = '20260101_api-new-room_unknown_000001.jsonl';
    // Another process has named the file of a new conversation, and writes into it next.
    upsertChannelIndex('api:new-room', { filename, filenames: [filename], maxId: 0 }, listPath, new Map());
    vi.spyOn(fileCalls.opened, 'push').mockImplementation((path) => {
      if (path.endsWith('.jsonl')) {
        writeFileSync(join(dir, filename), `${JSON.stringify({
          type: 'message', id: 1, channelId: 'api:new-room', role: 'user', content: 'first', timestamp: 5_000,
        })}\n`);
      }
      return 0;
    });

    const started = new SessionStore(dir);

    expect(Object.keys(readList())).toEqual([room(0), 'api:new-room']);
    expect(started.listChannels().map(channel => channel.messageCount)).toEqual([1, 1]);
  });

  it('does not take a line for read that arrived while the file was read', () => {
    const { dir, journalNames } = openFolder(1);
    const filePath = join(dir, journalNames()[0]!);
    appendFileSync(filePath, '{damaged}\n');

    // It is told about the damaged line right after it has read the file.
    const entry = buildIndexEntryChain(room(0), [filePath], () => {
      appendFileSync(filePath, `${JSON.stringify({
        type: 'message', id: 2, channelId: room(0), role: 'user', content: 'second', timestamp: 5_000,
      })}\n`);
    });

    expect(entry.maxId).toBe(1);
    expect(entry.archiveFingerprint).not.toBe(fingerprintArchivePaths([filePath]));
  });
});

describe('a list that cannot be read', () => {
  it.each([
    ['is gone', (listPath: string) => { rmSync(listPath); }],
    ['is cut off', (listPath: string) => { writeFileSync(listPath, readFileSync(listPath, 'utf8').slice(0, 200)); }],
    ['is empty', (listPath: string) => { writeFileSync(listPath, ''); }],
    ['is of an unknown version', (listPath: string) => { writeFileSync(listPath, '{"version":99,"channels":{}}'); }],
  ])('does not make a running process forget its conversations when it %s', (_state, spoil) => {
    const { store, listPath, readList, journalNames } = openFolder();
    spoil(listPath);

    expect(store.getRecent(room(0), 5).map(entry => entry.content)).toEqual(['first']);
    say(store, room(1), 'second', 5_000);

    expect(store.getRecent(room(1), 5).map(entry => entry.content)).toEqual(['first', 'second']);
    expect(journalNames()).toHaveLength(2);
    expect(Object.keys(readList())).toEqual([room(0), room(1)]);
  });
});

describe('an entry made again from the files', () => {
  it('shows the last message that nobody withdrew', async () => {
    const { dir, store, listPath } = openFolder(1);
    await sayAndTakeBack(store, room(0), 2_000);
    const answer = store.getSessionActivity(room(0));
    expect(answer).toMatchObject({ messageCount: 1, lastActivityAt: 1_000, lastMessagePreview: 'first' });

    rmSync(listPath);
    expect(new SessionStore(dir).getSessionActivity(room(0))).toEqual(answer);
  });

  it('shows none when all that was said is withdrawn', async () => {
    const { dir, store } = openFolder(0);
    store.append({ channelId: room(0), role: 'system', content: 'a note', timestamp: 1_000 });
    await sayAndTakeBack(store, room(0), 2_000);
    const restarted = new SessionStore(dir);
    expect(restarted.count(room(0))).toBe(1);

    // Reads everything, and puts what it read into the list.
    await restarted.reloadChannelFromDisk(room(0));

    expect(restarted.getSessionActivity(room(0))).toBeNull();
    expect(restarted.listSessionsByRecentActivity()).toEqual([]);
  });

  it('does not forget a withdrawal at a start, although its line is gone', async () => {
    const { dir, store, readList } = openFolder(1);
    await sayAndTakeBack(store, room(0), 2_000);
    const filePath = join(dir, readList()[room(0)]!.filename);
    writeFileSync(filePath, readFileSync(filePath, 'utf8').replace(/[^\n]*\n$/u, ''));

    new SessionStore(dir);

    expect(new SessionStore(dir).getRecent(room(0), 5).map(entry => entry.content)).toEqual(['first']);
  });

  it('is complete when the last message has no text', () => {
    const { dir, store } = openFolder(2);
    say(store, room(0), ' ', 2_000);
    const restarted = new SessionStore(dir);
    restarted.listChannels();

    fileCalls.clear();
    expect(restarted.getSessionActivity(room(0))).toMatchObject({ messageCount: 2, lastMessagePreview: '' });
    expect(new SessionStore(dir).getSessionActivity(room(0))).toMatchObject({ messageCount: 2, lastMessagePreview: '' });
    const journalOpens = fileCalls.opened.filter(path => path.endsWith('.jsonl')).length;
    expect(journalOpens).toBe(2);
  });
});
