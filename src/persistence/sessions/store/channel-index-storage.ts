import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { writeJsonAtomic } from '../../../shared/utils/fs.js';
import {
  fingerprintJournalArchive,
  listJournalFolder,
  type JournalFolderListing,
} from '../../journals/journal-utils.js';
import {
  CHANNEL_INDEX_VERSION,
  channelIndexEntryEquals,
  normalizeOptionalHmac,
  normalizeOptionalJournalType,
  normalizeOptionalMarker,
  normalizeOptionalNonNegativeNumber,
  normalizeOptionalSessionEntryRole,
  normalizeOptionalString,
  type ChannelIndexEntry,
  type ChannelIndexFile,
} from '../store-primitives.js';
import { isSessionJournalFilename } from './channel-filenames.js';
import { normalizeChannelPrivacy } from '../../../system/trust/context-envelope.js';
import { withChannelIndexWriteLock } from './channel-index-write-lock.js';

const log = createComponentLogger('SessionStore');

/**
 * The state the file had when a list in memory was last the same as it. Kept
 * here and not by the owner of the list, because whoever writes the file has to
 * note its new state while the lock still keeps everybody else away.
 */
const knownFileStates = new WeakMap<ReadonlyMap<string, ChannelIndexEntry>, string | null>();

function readFileState(channelIndexPath: string): string | null {
  const stats = statSync(channelIndexPath, { throwIfNoEntry: false });
  return stats ? [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':') : null;
}

/** Names the files in full, as the journal runtime does: both have to give the same text for the same files. */
export function fingerprintArchivePaths(
  filePaths: readonly string[],
  archivePathsOf?: JournalFolderListing['archivePathsOf'],
): string | null {
  return joinArchiveFingerprints(filePaths.map((path) => {
    const filePath = resolve(path);
    const fingerprint = fingerprintJournalArchive(filePath, archivePathsOf);
    return fingerprint && `${filePath}=${fingerprint}`;
  }));
}

export function fingerprintIndexedFiles(
  sessionsDir: string,
  entry: Pick<ChannelIndexEntry, 'filenames'>,
  archivePathsOf?: JournalFolderListing['archivePathsOf'],
): string | null {
  return fingerprintArchivePaths(entry.filenames.map(filename => join(sessionsDir, filename)), archivePathsOf);
}

/** The fingerprint of a chain from those of its files; null when there is none of one of them. */
export function joinArchiveFingerprints(fingerprints: ReadonlyArray<string | null>): string | null {
  return fingerprints.length > 0 && fingerprints.every(Boolean) ? fingerprints.join('|') : null;
}

export function parseChannelIndexEntry(raw: unknown): ChannelIndexEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.filename !== 'string' || row.filename.length === 0) return null;
  const filenames = row.filenames === undefined
    ? [row.filename]
    : Array.isArray(row.filenames)
      && row.filenames.every(filename => typeof filename === 'string' && filename.length > 0)
      ? row.filenames as string[]
      : [];
  if (filenames.length === 0 || filenames.length !== new Set(filenames).size) return null;
  if (filenames.some(filename => (
    filename !== basename(filename)
    || filename.includes('\\')
    || !isSessionJournalFilename(filename)
  ))) return null;
  if (filenames.at(-1) !== row.filename) return null;

  const entry: ChannelIndexEntry = {
    filename: row.filename,
    filenames,
  };
  if (typeof row.channelId === 'string' && row.channelId.trim().length > 0) {
    entry.channelId = row.channelId.trim();
  }
  const messageCount = normalizeOptionalNonNegativeNumber(row.messageCount);
  if (messageCount !== undefined) entry.messageCount = messageCount;
  const activeTurnTombstoneCount = normalizeOptionalNonNegativeNumber(row.activeTurnTombstoneCount);
  if (activeTurnTombstoneCount !== undefined) entry.activeTurnTombstoneCount = activeTurnTombstoneCount;
  if (Array.isArray(row.activeTurnTombstoneIds)) {
    entry.activeTurnTombstoneIds = [...new Set(row.activeTurnTombstoneIds
      .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
      .map(candidate => candidate.trim()))].sort();
  }
  const archiveFingerprint = normalizeOptionalString(row.archiveFingerprint);
  if (archiveFingerprint !== undefined) entry.archiveFingerprint = archiveFingerprint;
  if (Array.isArray(row.compactionFilenames)) {
    const compactionFilenames = row.compactionFilenames
      .filter((candidate): candidate is string => typeof candidate === 'string');
    if (
      compactionFilenames.length !== row.compactionFilenames.length
      || compactionFilenames.some(filename => !filenames.includes(filename))
    ) return null;
    entry.compactionFilenames = [...new Set(compactionFilenames)];
  }
  const lastTimestamp = normalizeOptionalNonNegativeNumber(row.lastTimestamp);
  if (lastTimestamp !== undefined) entry.lastTimestamp = lastTimestamp;
  const lastMessageTimestamp = normalizeOptionalNonNegativeNumber(row.lastMessageTimestamp);
  if (lastMessageTimestamp !== undefined) entry.lastMessageTimestamp = lastMessageTimestamp;
  const lastMessageRole = normalizeOptionalSessionEntryRole(row.lastMessageRole);
  if (lastMessageRole !== undefined) entry.lastMessageRole = lastMessageRole;
  const lastMessageAuthorName = normalizeOptionalString(row.lastMessageAuthorName);
  if (lastMessageAuthorName !== undefined) entry.lastMessageAuthorName = lastMessageAuthorName;
  const lastMessagePreview = normalizeOptionalString(row.lastMessagePreview);
  if (lastMessagePreview !== undefined) entry.lastMessagePreview = lastMessagePreview;
  if (row.storedChannelPrivacy === null) entry.storedChannelPrivacy = null;
  else {
    const storedChannelPrivacy = normalizeChannelPrivacy(row.storedChannelPrivacy);
    if (storedChannelPrivacy !== undefined) entry.storedChannelPrivacy = storedChannelPrivacy;
  }
  const maxId = normalizeOptionalNonNegativeNumber(row.maxId);
  if (maxId !== undefined) entry.maxId = maxId;
  const lastHmac = normalizeOptionalHmac(row.lastHmac);
  if (lastHmac !== undefined) entry.lastHmac = lastHmac;
  const lastExtractionCoveredUpTo = normalizeOptionalNonNegativeNumber(row.lastExtractionCoveredUpTo);
  if (lastExtractionCoveredUpTo !== undefined) {
    entry.lastExtractionCoveredUpTo = lastExtractionCoveredUpTo;
  }
  const lastJournalType = normalizeOptionalJournalType(row.lastJournalType);
  if (lastJournalType) entry.lastJournalType = lastJournalType;
  const lastMarker = normalizeOptionalMarker(row.lastMarker);
  if (lastMarker) entry.lastMarker = lastMarker;
  return entry;
}

/** Whether there was a file that could be read. */
export function loadChannelIndex(
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
  options: { persistMigration?: boolean } = {},
): boolean {
  if (!existsSync(channelIndexPath)) return false;
  let isRead = false;
  try {
    const parsed = JSON.parse(readFileSync(channelIndexPath, 'utf-8')) as ChannelIndexFile;
    const version = (parsed as { version?: unknown }).version;
    if (
      (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== CHANNEL_INDEX_VERSION)
      || typeof parsed.channels !== 'object'
    ) {
      log.warn('Ignoring invalid channel index payload', { path: channelIndexPath, version });
      return false;
    }
    for (const [channelId, rawEntry] of Object.entries(parsed.channels)) {
      const entry = parseChannelIndexEntry(rawEntry);
      if (entry) channelIndex.set(channelId, entry);
    }
    isRead = true;
    if (version !== CHANNEL_INDEX_VERSION && options.persistMigration !== false) {
      changeChannelIndex(channelIndexPath, channelIndex, () => true);
    }
  } catch (error) {
    log.warn('Failed to parse channel index file; falling back to disk scan', {
      path: channelIndexPath,
      error: toErrorMessage(error),
    });
  }
  return isRead;
}

/** Brings a list in memory up to date. Reads the file only when it is not the one already known. */
export function refreshChannelIndex(
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
): void {
  // Taken before the content, so that a change in between is seen the next time.
  const state = readFileState(channelIndexPath);
  if (knownFileStates.get(channelIndex) === state) return;
  const latest = new Map<string, ChannelIndexEntry>();
  // A lost list is no reason to forget the conversations: the next message of
  // each would start a second file, without what was said before.
  if (loadChannelIndex(channelIndexPath, latest)) replaceLocalIndex(channelIndex, latest);
  knownFileStates.set(channelIndex, state);
}

function replaceLocalIndex(
  target: Map<string, ChannelIndexEntry>,
  source: ReadonlyMap<string, ChannelIndexEntry>,
): void {
  target.clear();
  for (const [sessionId, entry] of source.entries()) target.set(sessionId, entry);
}

function writeChannelIndexFile(
  channelIndexPath: string,
  channelIndex: ReadonlyMap<string, ChannelIndexEntry>,
): void {
  const payload: ChannelIndexFile = {
    version: CHANNEL_INDEX_VERSION,
    channels: Object.fromEntries(channelIndex.entries()),
  };
  writeJsonAtomic(channelIndexPath, payload);
}

/**
 * Changes what stands in the file now, not what this process remembers of it:
 * other processes write the list too. Only a list that is lost is written back
 * from memory. `change` says whether there is anything to write.
 */
function changeChannelIndex(
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
  change: (latest: Map<string, ChannelIndexEntry>) => boolean,
): void {
  withChannelIndexWriteLock(channelIndexPath, () => {
    let state = readFileState(channelIndexPath);
    const latest = new Map<string, ChannelIndexEntry>();
    if (!loadChannelIndex(channelIndexPath, latest, { persistMigration: false })) {
      replaceLocalIndex(latest, channelIndex);
    }
    if (change(latest)) {
      writeChannelIndexFile(channelIndexPath, latest);
      state = readFileState(channelIndexPath);
    }
    replaceLocalIndex(channelIndex, latest);
    knownFileStates.set(channelIndex, state);
  });
}

export function saveChannelIndex(
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
): void {
  withChannelIndexWriteLock(channelIndexPath, () => writeChannelIndexFile(channelIndexPath, channelIndex));
}

function putEntry(
  channelIndex: Map<string, ChannelIndexEntry>,
  channelId: string,
  entry: ChannelIndexEntry,
): boolean {
  if (channelIndexEntryEquals(channelIndex.get(channelId), entry)) return false;
  channelIndex.set(channelId, entry);
  return true;
}

/** For a caller nobody can overtake: it holds the write lock of the conversation, or has just named its first file. */
export function upsertChannelIndex(
  channelId: string,
  entry: ChannelIndexEntry,
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
): void {
  changeChannelIndex(channelIndexPath, channelIndex, latest => putEntry(latest, channelId, entry));
}

/** An entry of the list that does not fit the folder, and the state its files were in when that was seen. */
export interface OutdatedIndexEntry {
  entry: ChannelIndexEntry;
  archiveFingerprint: string | null;
}

/**
 * For what was found out without that lock. Somebody can have written into a
 * conversation since and put a newer entry into the list, so each change counts
 * only while the files are still as they were. An `outdated` entry must stand
 * there unchanged as well. Writes the file once for all of them, and not at all
 * when there is nothing to change.
 */
export function upsertChannelIndexEntries(
  entries: ReadonlyMap<string, ChannelIndexEntry>,
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
  outdated: ReadonlyMap<string, OutdatedIndexEntry> = new Map(),
): void {
  if (entries.size === 0 && outdated.size === 0) return;
  const sessionsDir = dirname(channelIndexPath);
  changeChannelIndex(channelIndexPath, channelIndex, (latest) => {
    const { archivePathsOf } = listJournalFolder(sessionsDir);
    const isAsSeen = (entry: ChannelIndexEntry, archiveFingerprint: string | null): boolean => (
      fingerprintIndexedFiles(sessionsDir, entry, archivePathsOf) === archiveFingerprint
    );
    let changed = false;
    for (const [channelId, { entry, archiveFingerprint }] of outdated) {
      if (!isAsSeen(entry, archiveFingerprint)) continue;
      changed = deleteEntryIfUnchanged(latest, channelId, entry) || changed;
    }
    for (const [channelId, entry] of entries) {
      const archiveFingerprint = entry.archiveFingerprint ?? null;
      if (!isAsSeen(entry, archiveFingerprint)) continue;
      // That its files have gone is no reason to bring a conversation back into the list.
      if (!archiveFingerprint && !latest.has(channelId)) continue;
      changed = putEntry(latest, channelId, entry) || changed;
    }
    return changed;
  });
}

function deleteEntryIfUnchanged(
  channelIndex: Map<string, ChannelIndexEntry>,
  channelId: string,
  expected: ChannelIndexEntry,
): boolean {
  return channelIndexEntryEquals(channelIndex.get(channelId), expected) && channelIndex.delete(channelId);
}

export function deleteChannelIndexEntryIfUnchanged(
  channelId: string,
  expected: ChannelIndexEntry,
  channelIndexPath: string,
  channelIndex: Map<string, ChannelIndexEntry>,
): boolean {
  let deleted = false;
  changeChannelIndex(channelIndexPath, channelIndex, (latest) => {
    deleted = deleteEntryIfUnchanged(latest, channelId, expected);
    return deleted;
  });
  return deleted;
}
