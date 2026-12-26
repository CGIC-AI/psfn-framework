import { join } from 'node:path';
import { listJournalFolder, type JournalFolderListing } from '../../journals/journal-utils.js';
import {
  isReadableSessionJournalFilename,
  isSessionJournalFilename,
  parseSessionSegmentFilename,
  readChannelIdFromFile,
} from './channel-filenames.js';
import { fingerprintArchivePaths, joinArchiveFingerprints } from './channel-index-storage.js';

export interface SessionFileChain {
  channelId: string;
  rootFilename: string;
  filenames: string[];
  filePaths: string[];
  /** The state of the files before they were read; null when one has gone since the folder was listed. */
  archiveFingerprint: string | null;
}

export interface IncompleteSessionFileChain {
  channelId: string;
  rootFilename: string;
  segmentNumbers: number[];
}

/** Which channel a file names in its first line, by the name of the file. Holds for exactly one state of the file. */
export type NamedChannels = Map<string, { archiveFingerprint: string; channelId: string }>;

/**
 * Each file says itself which channel it belongs to, so each one is opened. A
 * caller that asks again and again keeps `namedChannels` for it: then only the
 * files that have changed since are opened.
 */
export function discoverSessionFileChains(
  sessionsDir: string,
  indexedChannelByFilename: ReadonlyMap<string, string> = new Map(),
  options: { includeLegacyFilenames?: boolean; namedChannels?: NamedChannels } = {},
): {
  chains: SessionFileChain[];
  incompleteChains: IncompleteSessionFileChain[];
  archivePathsOf: JournalFolderListing['archivePathsOf'];
} {
  const { filenames, archivePathsOf } = listJournalFolder(sessionsDir);
  const scanned = filenames
    .filter(filename => (
      isSessionJournalFilename(filename)
      && (options.includeLegacyFilenames !== false || isReadableSessionJournalFilename(filename))
    ))
    .map((filename) => {
      const filePath = join(sessionsDir, filename);
      const archiveFingerprint = fingerprintArchivePaths([filePath], archivePathsOf);
      const known = options.namedChannels?.get(filename);
      const namedChannelId = known && known.archiveFingerprint === archiveFingerprint
        ? known.channelId
        : readChannelIdFromFile(filePath, archivePathsOf);
      const segment = parseSessionSegmentFilename(filename);
      return {
        filename,
        filePath,
        archiveFingerprint,
        namedChannelId,
        channelId: namedChannelId ?? indexedChannelByFilename.get(filename),
        rootFilename: segment.rootFilename,
        segmentNumber: segment.segmentNumber,
      };
    });

  options.namedChannels?.clear();
  for (const { filename, archiveFingerprint, namedChannelId } of scanned) {
    if (archiveFingerprint && namedChannelId) {
      options.namedChannels?.set(filename, { archiveFingerprint, channelId: namedChannelId });
    }
  }

  const groupedByRoot = new Map<string, typeof scanned>();
  for (const file of scanned) {
    const group = groupedByRoot.get(file.rootFilename) ?? [];
    group.push(file);
    groupedByRoot.set(file.rootFilename, group);
  }

  const chains: SessionFileChain[] = [];
  const incompleteChains: IncompleteSessionFileChain[] = [];
  for (const group of groupedByRoot.values()) {
    const ordered = [...group].sort((left, right) => left.segmentNumber - right.segmentNumber);
    const channelIds = [...new Set(ordered.map(entry => entry.channelId).filter(Boolean))] as string[];
    const channelId = channelIds.length === 1 ? channelIds[0]! : null;
    if (
      !channelId
      || !ordered.every((entry, index) => entry.segmentNumber === index + 1)
    ) {
      incompleteChains.push({
        channelId: channelId ?? (channelIds.join(',') || 'unknown'),
        rootFilename: ordered[0]!.rootFilename,
        segmentNumbers: ordered.map(entry => entry.segmentNumber),
      });
      continue;
    }
    chains.push({
      channelId,
      rootFilename: ordered[0]!.rootFilename,
      filenames: ordered.map(entry => entry.filename),
      filePaths: ordered.map(entry => entry.filePath),
      archiveFingerprint: joinArchiveFingerprints(ordered.map(entry => entry.archiveFingerprint)),
    });
  }

  chains.sort((left, right) => left.rootFilename.localeCompare(right.rootFilename));
  incompleteChains.sort((left, right) => left.rootFilename.localeCompare(right.rootFilename));
  return { chains, incompleteChains, archivePathsOf };
}
