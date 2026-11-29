import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildGracefulShutdownMarkerJournalEntry,
  journalToMarkerEntry,
  journalToSessionEntry,
  journalToTurnTombstoneEntry,
} from '../../journals/journal-utils.js';
import type { JournalEntry } from '../../../core/session/types.js';
import { foldStoredChannelPrivacy } from './session-cache-metadata.js';
import {
  isPreviewableSessionEntryRole,
  type ChannelCache,
  type ChannelIndexEntry,
  type CrashRecoveryExtractionCandidate,
} from '../store-primitives.js';

export function isGracefulShutdownEntry(entry: JournalEntry | null): boolean {
  const marker = entry ? journalToMarkerEntry(entry) : null;
  return marker?.marker === 'graceful_shutdown';
}

export function applyJournalState(cache: ChannelCache, entry: JournalEntry): void {
  cache.lastJournalEntry = entry;
  cache.lastTimestamp = entry.timestamp;

  const message = journalToSessionEntry(entry);
  if (message) {
    cache.storedChannelPrivacy = foldStoredChannelPrivacy(cache.storedChannelPrivacy, [message.channelVisibility]);
  }
  // Only conversational (user/assistant) messages surface as a preview; system/
  // tool scaffold entries never overwrite the last conversational message.
  if (message && isPreviewableSessionEntryRole(message.role)) {
    cache.lastMessageTimestamp = message.timestamp;
    cache.lastMessageRole = message.role;
    cache.lastMessageAuthorName = message.authorName;
    cache.lastMessagePreview = message.content.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (cache.lastMessagePreview.length === 120 && message.content.replace(/\s+/g, ' ').trim().length > 120) {
      cache.lastMessagePreview = `${cache.lastMessagePreview.slice(0, 117)}...`;
    }
  }

  const marker = journalToMarkerEntry(entry);
  if (marker?.marker === 'extraction' && typeof marker.coveredUpTo === 'number') {
    cache.lastExtractionCoveredUpTo = Math.max(cache.lastExtractionCoveredUpTo, marker.coveredUpTo);
  }

  const tombstone = journalToTurnTombstoneEntry(entry);
  if (tombstone) {
    if (tombstone.action === 'redact') {
      cache.turnTombstones.add(tombstone.targetId);
    } else {
      cache.turnTombstones.delete(tombstone.targetId);
    }
    cache.activeTurnTombstoneCount = cache.turnTombstones.size;
  }
}

export function markGracefulShutdownForActiveChannels(params: {
  channels: Map<string, ChannelCache>;
  timestamp: number;
  skipChannels?: ReadonlySet<string>;
  writeJournalEntry: (cache: ChannelCache, journal: JournalEntry) => void;
}): string[] {
  const marked: string[] = [];

  for (const [channelId, cache] of params.channels.entries()) {
    if (params.skipChannels?.has(channelId)) continue;
    if (!cache.lastJournalEntry) continue;
    if (isGracefulShutdownEntry(cache.lastJournalEntry)) continue;

    const id = cache.nextId++;
    const journal = buildGracefulShutdownMarkerJournalEntry(id, channelId, params.timestamp);
    params.writeJournalEntry(cache, journal);
    marked.push(channelId);
  }

  return marked;
}

export function getUncleanShutdownChannels(params: {
  sessionsDir: string;
  channelIndex: Map<string, ChannelIndexEntry>;
  primeChannelIndexFromDisk: () => void;
  ensureChannelIndexEntry: (channelId: string, filePaths: readonly string[]) => ChannelIndexEntry;
  rehydrateLastJournalEntry: (channelId: string, indexEntry: ChannelIndexEntry) => JournalEntry | null;
}): string[] {
  params.primeChannelIndexFromDisk();
  const channels: string[] = [];

  for (const [channelId, indexEntry] of params.channelIndex.entries()) {
    const filePaths = indexEntry.filenames.map(filename => join(params.sessionsDir, filename));
    if (filePaths.some(filePath => !existsSync(filePath))) continue;

    const ensured = params.ensureChannelIndexEntry(channelId, filePaths);
    const lastEntry = params.rehydrateLastJournalEntry(channelId, ensured);
    if (!lastEntry) continue;
    if (isGracefulShutdownEntry(lastEntry)) continue;
    channels.push(channelId);
  }

  return channels;
}

export function getCrashRecoveryExtractionCandidates(params: {
  getUncleanShutdownChannels: () => string[];
  ensureChannelFullyLoaded: (channelId: string) => ChannelCache | null;
}): CrashRecoveryExtractionCandidate[] {
  const candidates: CrashRecoveryExtractionCandidate[] = [];

  for (const channelId of params.getUncleanShutdownChannels()) {
    const cache = params.ensureChannelFullyLoaded(channelId);
    if (!cache || !cache.lastJournalEntry) continue;
    if (isGracefulShutdownEntry(cache.lastJournalEntry)) continue;

    const unextractedEntries = cache.entries.filter(
      entry => entry.id > cache.lastExtractionCoveredUpTo,
    );
    if (unextractedEntries.length === 0) continue;

    candidates.push({
      channelId,
      unextractedEntries: [...unextractedEntries],
      lastExtractionCoveredUpTo: cache.lastExtractionCoveredUpTo,
    });
  }

  return candidates;
}
