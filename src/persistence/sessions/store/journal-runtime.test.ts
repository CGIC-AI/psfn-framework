import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildMessageJournalEntry, buildTurnTombstoneJournalEntry } from '../../journals/journal/entries.js';
import { createFilesystemSessionArchivePort, type SessionArchiveHandle } from '../../journals/journal/port.js';
import { buildSessionHmacKeyring, signJournalEntry } from '../../journals/journal-utils.js';
import { SessionJournalRuntime } from './journal-runtime.js';
import { createKeyringIntegrityProvider, type ChannelCache, type ChannelIndexEntry } from '../store-primitives.js';
import type { JournalEntry, SessionEntry } from '../../../core/session/types.js';
import type { TranscriptProjectionPort } from '../transcript-projection-port.js';

describe('SessionJournalRuntime', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    dirs.length = 0;
  });

  it('uses the injected journal port for persistence and tail reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-journal-runtime-'));
    dirs.push(dir);
    const filePath = join(dir, 'session.jsonl');
    const port = createFilesystemSessionArchivePort();
    const appendSpy = vi.spyOn(port, 'appendJournalEntry');
    const tailSpy = vi.spyOn(port, 'readJournalTailEntries');
    const runtime = new SessionJournalRuntime(null, port);
    const archive = runtime.openArchive('ch1', filePath);
    const cache = {
      channelId: 'ch1',
      entries: [],
      compactions: [],
      compactionArchivePaths: new Set(),
      turnTombstones: new Set<string>(),
      activeTurnTombstoneCount: 0,
      nextId: 1,
      lastHmac: null,
      lastExtractionCoveredUpTo: 0,
      lastJournalEntry: null,
      archivePaths: [filePath],
      resolvedPath: filePath,
      messageCount: 0,
      lastTimestamp: 0,
      lastMessageTimestamp: 0,
      lastMessageRole: null,
      lastMessageAuthorName: undefined,
      lastMessagePreview: '',
      fullyLoaded: true,
      archiveFingerprint: null,
      recentEntriesByLimit: new Map(),
    } satisfies ChannelCache;
    const entry: Omit<SessionEntry, 'id'> = {
      channelId: 'ch1',
      role: 'user',
      content: 'hello',
      timestamp: 1_000,
    };

    runtime.writeJournalEntry({
      cache,
      archive,
      journal: buildMessageJournalEntry(1, entry),
    });

    expect(appendSpy).toHaveBeenCalledWith(archive, expect.objectContaining({
      id: 1,
      channelId: 'ch1',
      type: 'message',
    }));
    const recent = runtime.readRecentEntriesFromTail(archive, 1);
    expect(tailSpy).toHaveBeenCalledWith(archive, {
      messageLimit: 1,
      includeBoundaryEntry: true,
    });
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      id: 1,
      channelId: 'ch1',
      content: 'hello',
    });
  });

  it('marks projection drift instead of failing authoritative replay when backfill fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-journal-runtime-backfill-'));
    dirs.push(dir);
    const port = createFilesystemSessionArchivePort();
    const runtime = new SessionJournalRuntime(null, port);
    const archive = runtime.createArchive(dir, 'ch-projection', { timestamp: 1_000 });
    const filePath = runtime.resolveArchivePath(archive);
    const cache = {
      channelId: 'ch-projection',
      entries: [],
      compactions: [],
      compactionArchivePaths: new Set(),
      turnTombstones: new Set<string>(),
      activeTurnTombstoneCount: 0,
      nextId: 1,
      lastHmac: null,
      lastExtractionCoveredUpTo: 0,
      lastJournalEntry: null,
      archivePaths: [filePath],
      resolvedPath: filePath,
      messageCount: 0,
      lastTimestamp: 0,
      lastMessageTimestamp: 0,
      lastMessageRole: null,
      lastMessageAuthorName: undefined,
      lastMessagePreview: '',
      fullyLoaded: true,
      archiveFingerprint: null,
      recentEntriesByLimit: new Map(),
    } satisfies ChannelCache;

    runtime.writeJournalEntry({
      cache,
      archive,
      journal: buildMessageJournalEntry(1, {
        channelId: 'ch-projection',
        role: 'user',
        content: 'projection replay source of truth',
        timestamp: 1_000,
      }),
    });

    const projection: TranscriptProjectionPort = {
      upsertSessionEntry: vi.fn(),
      replaceChannelEntries: vi.fn(() => {
        throw new Error('projection backfill offline');
      }),
      countProjectedMessages: vi.fn(() => 0),
      markProjectionDrift: vi.fn(),
      clearProjectionDrift: vi.fn(),
      listProjectionDrift: vi.fn(() => []),
    };
    const channelIndex = new Map<string, ChannelIndexEntry>([
      ['ch-projection', {
        filename: filePath.split('/').at(-1)!,
        filenames: [filePath.split('/').at(-1)!],
        messageCount: 1,
      }],
    ]);

    expect(() => {
      runtime.backfillTranscriptProjectionFromDisk({
        transcriptProjection: projection,
        channelIndex,
        sessionsDir: dir,
      });
    }).not.toThrow();
    expect(projection.replaceChannelEntries).toHaveBeenCalledWith(
      'ch-projection',
      [
        expect.objectContaining({
          channelId: 'ch-projection',
          content: 'projection replay source of truth',
        }),
      ],
    );
    expect(projection.markProjectionDrift).toHaveBeenCalledWith(
      'ch-projection',
      'projection backfill offline',
    );
  });

  it('renders one full unverified_history notice when a failed run begins with a non-rendered entry (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-journal-g59z-'));
    dirs.push(dir);
    const channelId = 'ch-g59z';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-test-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };

    // A contiguous HMAC-failed run that BEGINS with a non-rendered entry type
    // (a tombstone, which never emits an unverified_history wrapper) followed by
    // a rendered failed message. The message must still show the FULL notice.
    const tombstone = sign(buildTurnTombstoneJournalEntry(1, channelId, {
      turnId: 'turn:nonexistent',
      action: 'redact',
      timestamp: 1_000,
      actor: 'admin:test',
      reason: 'privacy request',
    }));
    const message = sign(buildMessageJournalEntry(2, {
      channelId,
      role: 'user',
      content: 'secret content that failed verification',
      timestamp: 2_000,
    }));
    // Tamper both after signing so each fails HMAC as one contiguous run.
    const tamperedTombstone: JournalEntry = { ...tombstone, timestamp: 9_999 };
    const tamperedMessage: JournalEntry = { ...message, content: 'tampered secret content' };

    const port = createFilesystemSessionArchivePort();
    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const runtime = new SessionJournalRuntime(provider, port);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, [tamperedTombstone, tamperedMessage]);

    const cache = runtime.loadChannelChain([archive]);
    const rendered = cache.entries.map(entry => entry.content).join('\n');
    // The leading tombstone must NOT have consumed the run's single notice, so
    // the first rendered failed message shows the full boilerplate, not a bare
    // continuation tag.
    expect(rendered).toContain('<unverified_history>');
    expect(rendered).not.toContain('<unverified_history continued>');
    expect(rendered.match(/<unverified_history>/g)).toHaveLength(1);
  });

  /** Eight signed lines in two files, five in the first; every look ahead reaches two lines. */
  function openLookAheadChain() {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-journal-ahead-'));
    dirs.push(dir);
    const channelId = 'ch-ahead';
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:ahead-test-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');
    let previousHmac: string | null = null;
    const lines = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => {
      const signed = signJournalEntry(
        buildMessageJournalEntry(id, { channelId, role: 'user', content: `line ${id}`, timestamp: id * 1_000 }),
        keyring,
        previousHmac,
      );
      previousHmac = signed._hmac ?? null;
      return signed;
    });

    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const verifyAhead = vi.fn((_lines: readonly JournalEntry[], from: number, _previousHmac: string | null) => from + 2);
    const port = createFilesystemSessionArchivePort();
    const runtime = new SessionJournalRuntime({ ...provider, verifyAhead }, port);
    const archives = [lines.slice(0, 5), lines.slice(5)].map((part, index) => {
      const archive = runtime.openArchive(channelId, join(dir, `session-${index}.jsonl`));
      port.writeJournalFile(archive, part);
      return archive;
    });
    return { runtime, archives, lines, verifyAhead };
  }

  it('looks ahead from where the last look ended, and across files', () => {
    const { runtime, archives, lines, verifyAhead } = openLookAheadChain();

    expect(runtime.loadChannelChain(archives).entries.map(entry => entry.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(verifyAhead.mock.calls).toEqual([
      [lines.slice(0, 5), 0, null],
      [lines.slice(0, 5), 2, lines[1]!._hmac],
      [lines.slice(0, 5), 4, lines[3]!._hmac],
      [lines.slice(5), 0, lines[4]!._hmac],
      [lines.slice(5), 2, lines[6]!._hmac],
    ]);
  });

  // Each look: the lines it was given, and where among them it starts.
  it.each<[string, (runtime: SessionJournalRuntime, archives: SessionArchiveHandle[]) => SessionEntry[], unknown[]]>([
    ['the newest messages', (runtime, archives) => runtime.readRecentEntriesFromTailChain(archives, 5), [
      [[4, 5, 6, 7, 8], 0], [[4, 5, 6, 7, 8], 2], [[4, 5, 6, 7, 8], 4],
    ]],
    ['the page before a line', (runtime, archives) => runtime.readEntriesBefore(archives, 9, 5), [
      [[4, 5, 6, 7, 8], 0], [[4, 5, 6, 7, 8], 2], [[4, 5, 6, 7, 8], 4],
    ]],
    ['a range', (runtime, archives) => runtime.readEntriesInRangeFromChain(archives, 4, 8, 9), [
      [[6, 7, 8], 0], [[6, 7, 8], 2], [[1, 2, 3, 4, 5], 0], [[1, 2, 3, 4, 5], 2], [[1, 2, 3, 4, 5], 4],
    ]],
    ['a range up to the end', (runtime, archives) => runtime.readEntriesInRangeFromChain(archives, 4, 9, 8), [
      [[6, 7, 8], 0], [[6, 7, 8], 2], [[3, 4, 5], 0], [[3, 4, 5], 2],
    ]],
  ])('looks ahead when it reads %s', (_label, read, looks) => {
    const { runtime, archives, lines, verifyAhead } = openLookAheadChain();

    expect(read(runtime, archives).map(entry => entry.id)).toEqual([4, 5, 6, 7, 8]);
    expect(verifyAhead.mock.calls.map(([given, from]) => [given.map(line => line.id), from])).toEqual(looks);
    for (const [given, from, previousHmac] of verifyAhead.mock.calls) {
      expect(previousHmac).toBe(lines[given[from]!.id - 2]?._hmac ?? null);
    }
  });

  it('emits one content-free integrity-failure event on a broken run, deduped across reads (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-integrity-emit-'));
    dirs.push(dir);
    const channelId = 'ch-integrity';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-emit-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };
    const good = sign(buildMessageJournalEntry(1, {
      channelId, role: 'user', content: 'trusted', timestamp: 1_000,
    }));
    const m2 = sign(buildMessageJournalEntry(2, { channelId, role: 'user', content: 'a', timestamp: 2_000 }));
    const m3 = sign(buildMessageJournalEntry(3, { channelId, role: 'assistant', content: 'b', timestamp: 3_000 }));
    // Tamper entries 2 and 3 after signing → one contiguous failed run (ids 2-3).
    const tampered2: JournalEntry = { ...m2, content: 'tampered-a' };
    const tampered3: JournalEntry = { ...m3, content: 'tampered-b' };

    const events: Array<Parameters<
      import('../../../shared/contracts/session-integrity.js').SessionIntegrityObserver['recordIntegrityFailure']
    >[0]> = [];
    const observer = { recordIntegrityFailure: (event: (typeof events)[number]) => { events.push(event); } };

    const port = createFilesystemSessionArchivePort();
    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const runtime = new SessionJournalRuntime(provider, port, observer);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, [good, tampered2, tampered3]);

    runtime.loadChannelChain([archive]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      channelId,
      failedEntryCount: 2,
      firstFailedEntryId: 2,
      lastFailedEntryId: 3,
      contiguousRunCount: 1,
    });
    // No message content crosses the seam.
    expect(JSON.stringify(events[0])).not.toContain('tampered');

    // Re-reading the same broken session with an unchanged signature must NOT
    // re-emit (in-memory dedup mirrors the render-side collapse).
    runtime.loadChannelChain([archive]);
    expect(events).toHaveLength(1);
  });

  it('does not emit an integrity-failure event for a fully verified session (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-integrity-healthy-'));
    dirs.push(dir);
    const channelId = 'ch-healthy';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-healthy-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };
    const entries = [
      sign(buildMessageJournalEntry(1, { channelId, role: 'user', content: 'hi', timestamp: 1_000 })),
      sign(buildMessageJournalEntry(2, { channelId, role: 'assistant', content: 'hello', timestamp: 2_000 })),
    ];

    let emitted = 0;
    const observer = { recordIntegrityFailure: () => { emitted += 1; } };
    const port = createFilesystemSessionArchivePort();
    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const runtime = new SessionJournalRuntime(provider, port, observer);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, entries);

    runtime.loadChannelChain([archive]);
    expect(emitted).toBe(0);
  });

  it('emits one content-free incident when a bounded tail read covers the whole broken session (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-integrity-tail-emit-'));
    dirs.push(dir);
    const channelId = 'ch-tail-emit';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-tail-emit-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };
    const good = sign(buildMessageJournalEntry(1, {
      channelId, role: 'user', content: 'trusted', timestamp: 1_000,
    }));
    const m2 = sign(buildMessageJournalEntry(2, { channelId, role: 'user', content: 'a', timestamp: 2_000 }));
    const m3 = sign(buildMessageJournalEntry(3, { channelId, role: 'assistant', content: 'b', timestamp: 3_000 }));
    const tampered2: JournalEntry = { ...m2, content: 'tampered-a' };
    const tampered3: JournalEntry = { ...m3, content: 'tampered-b' };

    const events: Array<Parameters<
      import('../../../shared/contracts/session-integrity.js').SessionIntegrityObserver['recordIntegrityFailure']
    >[0]> = [];
    const observer = { recordIntegrityFailure: (event: (typeof events)[number]) => { events.push(event); } };

    const port = createFilesystemSessionArchivePort();
    const keyringProvider = createKeyringIntegrityProvider(keyring);
    if (!keyringProvider) throw new Error('Expected an integrity provider');
    const provider = { sign: keyringProvider.sign, verify: vi.fn(keyringProvider.verify) };
    const runtime = new SessionJournalRuntime(provider, port, observer);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, [good, tampered2, tampered3]);

    // Limit larger than the session: the bounded scan covers the whole archive,
    // which previously short-circuited past the full-load funnel and never
    // emitted an incident. The scan is coverage-equivalent to a full load, so
    // it emits the incident itself rather than replaying every row.
    const recent = runtime.readRecentEntriesFromTail(archive, 10);
    expect(events).toHaveLength(1);
    // Emission must not cost a second verification pass over the same rows:
    // one verify per entry, no full-load replay (bead g59z).
    expect(provider.verify).toHaveBeenCalledTimes(3);
    expect(events[0]).toMatchObject({
      channelId,
      failedEntryCount: 2,
      firstFailedEntryId: 2,
      lastFailedEntryId: 3,
    });
    // No message content crosses the seam.
    expect(JSON.stringify(events[0])).not.toContain('tampered');
    // Render-side handling is unchanged: failed entries are still fenced with
    // the unverified_history wrapper for the companion-visible transcript.
    expect(recent).toHaveLength(3);
    expect(recent[0]!.content).toBe('trusted');
    expect(recent[1]!.content).toContain('<unverified_history>');
    expect(recent[2]!.content).toContain('unverified_history');
  });

  it('emits an incident from a readEntriesBefore window that starts at the archive beginning (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-integrity-before-emit-'));
    dirs.push(dir);
    const channelId = 'ch-before-emit';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-before-emit-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };
    const good = sign(buildMessageJournalEntry(1, {
      channelId, role: 'user', content: 'trusted', timestamp: 1_000,
    }));
    const m2 = sign(buildMessageJournalEntry(2, { channelId, role: 'user', content: 'a', timestamp: 2_000 }));
    const m3 = sign(buildMessageJournalEntry(3, { channelId, role: 'assistant', content: 'b', timestamp: 3_000 }));
    const tampered2: JournalEntry = { ...m2, content: 'tampered-a' };
    const tampered3: JournalEntry = { ...m3, content: 'tampered-b' };

    const events: Array<Parameters<
      import('../../../shared/contracts/session-integrity.js').SessionIntegrityObserver['recordIntegrityFailure']
    >[0]> = [];
    const observer = { recordIntegrityFailure: (event: (typeof events)[number]) => { events.push(event); } };

    const port = createFilesystemSessionArchivePort();
    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const runtime = new SessionJournalRuntime(provider, port, observer);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, [good, tampered2, tampered3]);

    // The bounded window starts at the physical archive beginning
    // (oldestMessageIndex === 0), which previously skipped the canonical replay
    // and with it the incident emission.
    const messages = runtime.readEntriesBefore([archive], 4, 10);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      channelId,
      failedEntryCount: 2,
      firstFailedEntryId: 2,
      lastFailedEntryId: 3,
    });
    expect(JSON.stringify(events[0])).not.toContain('tampered');
    expect(messages).toHaveLength(3);
    expect(messages[1]!.content).toContain('<unverified_history>');
  });

  it('does not re-emit on a second identical bounded read of the same broken session (bead g59z)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-integrity-tail-dedup-'));
    dirs.push(dir);
    const channelId = 'ch-tail-dedup';
    const filePath = join(dir, 'session.jsonl');
    const keyring = buildSessionHmacKeyring({ serializedKeys: 'v1:g59z-tail-dedup-key', activeVersion: 'v1' });
    if (!keyring) throw new Error('Expected a test keyring');

    let previousHmac: string | null = null;
    const sign = (entry: JournalEntry): JournalEntry => {
      const result = signJournalEntry(entry, keyring, previousHmac);
      previousHmac = result._hmac ?? previousHmac;
      return result;
    };
    const good = sign(buildMessageJournalEntry(1, {
      channelId, role: 'user', content: 'trusted', timestamp: 1_000,
    }));
    const m2 = sign(buildMessageJournalEntry(2, { channelId, role: 'user', content: 'a', timestamp: 2_000 }));
    const tampered2: JournalEntry = { ...m2, content: 'tampered-a' };

    let emitted = 0;
    const observer = { recordIntegrityFailure: () => { emitted += 1; } };
    const port = createFilesystemSessionArchivePort();
    const provider = createKeyringIntegrityProvider(keyring);
    if (!provider) throw new Error('Expected an integrity provider');
    const runtime = new SessionJournalRuntime(provider, port, observer);
    const archive = runtime.openArchive(channelId, filePath);
    port.writeJournalFile(archive, [good, tampered2]);

    runtime.readRecentEntriesFromTail(archive, 10);
    expect(emitted).toBe(1);
    // A broken session is re-read on every context build; an unchanged failure
    // signature must not re-emit.
    runtime.readRecentEntriesFromTail(archive, 10);
    expect(emitted).toBe(1);
  });

  it('retries a full chain load when the archive generation changes during the read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-chain-generation-'));
    dirs.push(dir);
    const port = createFilesystemSessionArchivePort();
    const runtime = new SessionJournalRuntime(null, port);
    const archive = runtime.openArchive('ch-generation', join(dir, 'session.jsonl'));
    port.writeJournalFile(archive, [buildMessageJournalEntry(1, {
      channelId: 'ch-generation',
      role: 'user',
      content: 'stable after retry',
      timestamp: 1_000,
    })]);
    const generations = ['generation-1', 'generation-2', 'generation-2', 'generation-2'];
    const fingerprintSpy = vi.spyOn(port, 'fingerprintArchive')
      .mockImplementation(() => generations.shift() ?? 'generation-2');

    expect(runtime.loadChannelChain([archive]).entries.map(entry => entry.content)).toEqual([
      'stable after retry',
    ]);
    expect(fingerprintSpy).toHaveBeenCalledTimes(4);
  });

  it('retries a tail read when the archive generation changes during the read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-tail-generation-'));
    dirs.push(dir);
    const port = createFilesystemSessionArchivePort();
    const runtime = new SessionJournalRuntime(null, port);
    const archive = runtime.openArchive('ch-tail-generation', join(dir, 'session.jsonl'));
    port.writeJournalFile(archive, [buildMessageJournalEntry(1, {
      channelId: 'ch-tail-generation',
      role: 'assistant',
      content: 'tail stable after retry',
      timestamp: 1_000,
    })]);
    const generations = ['generation-1', 'generation-2', 'generation-2', 'generation-2'];
    const fingerprintSpy = vi.spyOn(port, 'fingerprintArchive')
      .mockImplementation(() => generations.shift() ?? 'generation-2');

    expect(runtime.readRecentEntriesFromTail(archive, 1).map(entry => entry.content)).toEqual([
      'tail stable after retry',
    ]);
    expect(fingerprintSpy).toHaveBeenCalledTimes(4);
  });
});
