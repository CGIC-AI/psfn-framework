import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { backfillLegacyTurnId } from '../../../core/turns/id.js';
import {
  journalToCompactionSummary,
  journalToSessionEntry,
  journalToTurnTombstoneEntry,
  type JournalIntegrityVerificationResult,
  resolveJournalIntegrityChainCandidates,
  wrapUnverifiedHistory,
} from '../../journals/journal-utils.js';
import type { CompactionSummary, JournalEntry, SessionEntry } from '../../../core/session/types.js';
import { resolveSessionEntryTurnContext } from '../../../core/session/turn-provenance.js';
import { isCogSecTombstoneSessionEntry } from '../../../core/cogsec/tombstones.js';
import type { TranscriptProjectionPort } from '../transcript-projection-port.js';
import type {
  ChannelCache,
  ChannelIndexEntry,
  SessionIntegrityProvider,
} from '../store-primitives.js';
import type {
  SessionIntegrityFailureEvent,
  SessionIntegrityObserver,
} from '../../../shared/contracts/session-integrity.js';
import { applyJournalState } from './crash-recovery.js';
import {
  fingerprintJournalArchiveChain,
  loadJournalArchiveChain,
  normalizeConsecutiveEntries,
  previousArchiveHmac,
  readEntriesInRangeFromJournalArchiveChain,
  readRecentEntriesFromJournalArchiveChain,
  rewriteJournalArchiveChain,
} from './journal-chain-runtime.js';
import {
  createFilesystemSessionArchivePort,
  type JournalFileMetadata,
  type SessionArchiveHandle,
  type SessionArchivePort,
} from '../../journals/journal/port.js';
import type { ReadJournalBeforeOptions, ReadJournalBeforeResult } from '../../journals/journal/types.js';

const log = createComponentLogger('SessionStore');

function appendUniqueHmacCandidate(
  target: Array<string | null>,
  candidate: string | null | undefined,
): void {
  if (candidate === undefined) return;
  if (target.some(existing => existing === candidate)) return;
  target.push(candidate);
}

function applyTurnTombstonesToSessionEntries(
  entries: readonly SessionEntry[],
  tombstones: ReadonlySet<string>,
): SessionEntry[] {
  if (tombstones.size === 0) return [...entries];

  return entries.filter((entry) => {
    let turnId: string;
    try {
      turnId = resolveSessionEntryTurnContext(entry).turnId;
    } catch {
      turnId = backfillLegacyTurnId(
        `legacy-turn:${entry.channelId}:${entry.id}:${entry.timestamp}:${entry.role}`,
      );
    }
    return !tombstones.has(turnId);
  });
}

interface EntriesBeforeRequest {
  archive: SessionArchiveHandle;
  options: ReadJournalBeforeOptions;
}

export class SessionJournalRuntime {
  private integrityProvider: SessionIntegrityProvider | null;
  private archivePort: SessionArchivePort;
  private transcriptProjectionFailureLogged = false;
  private quarantineWarningKeysByPath: Map<string, string> = new Map();
  private integrityObserver: SessionIntegrityObserver | null;
  // In-memory per-channel dedup of the integrity-failure signal (bead g59z):
  // a broken session is re-read every context build, so emit to the durable
  // subscriber only when the structural failure signature changes. Mirrors the
  // quarantine-warning dedup above. Durable dedup (one incident per session) is
  // enforced independently by the subscriber.
  private integritySignatureByChannel: Map<string, string> = new Map();

  constructor(
    integrityProvider: SessionIntegrityProvider | null,
    archivePort: SessionArchivePort = createFilesystemSessionArchivePort(),
    integrityObserver: SessionIntegrityObserver | null = null,
  ) {
    this.integrityProvider = integrityProvider;
    this.archivePort = archivePort;
    this.integrityObserver = integrityObserver;
    if (integrityProvider) {
      log.info('Session integrity mode: enabled (HMAC verification active)');
    } else {
      log.info('Session integrity mode: disabled (no keyring configured, entries load without verification)');
    }
  }

  openArchive(channelId: string, filePath: string): SessionArchiveHandle {
    return this.archivePort.openArchive(channelId, filePath);
  }

  createArchive(
    sessionsDir: string,
    channelId: string,
    seed: { timestamp: number; authorId?: string; authorName?: string },
  ): SessionArchiveHandle {
    return this.archivePort.createArchive(sessionsDir, channelId, seed);
  }

  resolveArchivePath(handle: SessionArchiveHandle): string {
    return this.archivePort.resolveArchivePath(handle);
  }

  scanArchiveMetadata(archive: SessionArchiveHandle): JournalFileMetadata {
    return this.archivePort.scanJournalFileMetadata(archive);
  }

  fingerprintArchive(archive: SessionArchiveHandle): string | null {
    return this.archivePort.fingerprintArchive(archive);
  }

  archiveByteLength(archive: SessionArchiveHandle): number {
    return this.archivePort.archiveByteLength(archive);
  }

  fingerprintArchiveChain(archives: readonly SessionArchiveHandle[]): string | null {
    return fingerprintJournalArchiveChain(this.archivePort, archives);
  }

  listPendingJournalChainRewriteRoots(sessionsDir: string): string[] {
    return this.archivePort.listPendingJournalChainRewriteRoots(sessionsDir);
  }

  recoverJournalChainRewrite(rootPath: string): void {
    this.archivePort.recoverJournalChainRewrite(rootPath);
  }

  verifyAndNormalizeEntry(
    entry: JournalEntry,
    previousHmacCandidates: readonly (string | null)[],
    // True when the current contiguous HMAC-failed run has already rendered its
    // full unverified_history notice, so this entry renders only the lightweight
    // continuation tag instead of repeating the 3-line boilerplate (bead g59z).
    // Fail-closed marking is unchanged: every failed entry is still returned
    // verified: false. Only entries that actually render a wrapper
    // (message/compaction) report renderedUnverifiedNotice: true, so a run that
    // begins with a non-rendered failed entry (tombstone/marker, non-string
    // message content) does not consume the run's single full notice.
    previousEntryUnverified = false,
  ): {
    entry: JournalEntry;
    nextHmacCandidates: Array<string | null>;
    verified: boolean;
    renderedUnverifiedNotice: boolean;
  } {
    if (!this.integrityProvider) {
      return {
        entry,
        nextHmacCandidates: typeof entry._hmac === 'string'
          ? [entry._hmac]
          : [...previousHmacCandidates],
        verified: true,
        renderedUnverifiedNotice: false,
      };
    }

    const candidateList = previousHmacCandidates.length > 0 ? previousHmacCandidates : [null];
    const verificationResults: JournalIntegrityVerificationResult[] = [];

    for (const previousHmac of candidateList) {
      let verification: JournalIntegrityVerificationResult;
      try {
        verification = this.integrityProvider.verify(entry, previousHmac);
      } catch (error) {
        throw new Error(
          `Session integrity verification failed: ${toErrorMessage(error)}`,
        );
      }

      verificationResults.push(verification);
      if (verification.verified) {
        return {
          entry,
          nextHmacCandidates: resolveJournalIntegrityChainCandidates(verification, previousHmac),
          verified: true,
          renderedUnverifiedNotice: false,
        };
      }
    }

    const fallbackVerification = verificationResults[0] ?? {
      verified: false,
      observedHmac: typeof entry._hmac === 'string' ? entry._hmac : null,
      reason: 'missing_signature',
    } satisfies JournalIntegrityVerificationResult;
    const nextHmacCandidates: Array<string | null> = [];
    for (let index = 0; index < verificationResults.length; index++) {
      const previousHmac = candidateList[index] ?? null;
      const verification = verificationResults[index];
      if (!verification) continue;
      for (const candidate of resolveJournalIntegrityChainCandidates(verification, previousHmac)) {
        appendUniqueHmacCandidate(nextHmacCandidates, candidate);
      }
    }

    const wrapOptions = { continuation: previousEntryUnverified };
    if (entry.type === 'message' && typeof entry.content === 'string') {
      return {
        entry: {
          ...entry,
          content: wrapUnverifiedHistory(entry.content, fallbackVerification.reason, wrapOptions),
        },
        nextHmacCandidates,
        verified: false,
        renderedUnverifiedNotice: true,
      };
    }

    if (entry.type === 'compaction' && typeof entry.summary === 'string') {
      return {
        entry: {
          ...entry,
          summary: wrapUnverifiedHistory(entry.summary, fallbackVerification.reason, wrapOptions),
        },
        nextHmacCandidates,
        verified: false,
        renderedUnverifiedNotice: true,
      };
    }

    // A failed entry with no rendered wrapper (tombstone/marker, or a message
    // whose content is not a string) is still fail-closed as verified: false but
    // does NOT consume the run's single full notice — the next rendered failed
    // entry must still show the full boilerplate (bead g59z).
    return {
      entry,
      nextHmacCandidates,
      verified: false,
      renderedUnverifiedNotice: false,
    };
  }

  warnAboutQuarantinedEntries(
    channelId: string,
    archive: SessionArchiveHandle,
    quarantinedCount: number,
    loadedCount: number,
  ): void {
    const warningKey = `${quarantinedCount}:${loadedCount}`;
    const filePath = this.archivePort.resolveArchivePath(archive);
    if (this.quarantineWarningKeysByPath.get(filePath) === warningKey) return;
    this.quarantineWarningKeysByPath.set(filePath, warningKey);

    log.warn(
      `Channel ${channelId}: ${quarantinedCount} quarantined entries, ${loadedCount} entries loaded successfully`,
      {
        path: filePath,
        quarantinePath: this.archivePort.quarantineSidecarPath(archive),
      },
    );
  }

  private recordIntegrityFailure(event: SessionIntegrityFailureEvent): void {
    if (!this.integrityObserver) return;
    const signature = `${event.failedEntryCount}:${event.firstFailedEntryId}:${event.lastFailedEntryId}:${event.contiguousRunCount}`;
    if (this.integritySignatureByChannel.get(event.channelId) === signature) return;
    this.integritySignatureByChannel.set(event.channelId, signature);
    // The subscriber owns durability; a recording failure must never break the
    // fail-closed read path (which already fenced every failed entry).
    try {
      this.integrityObserver.recordIntegrityFailure(event);
    } catch (error) {
      log.warn('Session integrity incident recording failed; session read is unaffected', {
        channelId: event.channelId,
        error: toErrorMessage(error),
      });
    }
  }

  private chainContext() {
    return {
      archivePort: this.archivePort,
      normalizeEntry: (entry: JournalEntry, candidates: readonly (string | null)[], previousEntryUnverified?: boolean) =>
        this.verifyAndNormalizeEntry(entry, candidates, previousEntryUnverified),
      verifyAhead: (lines: readonly JournalEntry[], from: number, previousHmac: string | null): number => (
        this.integrityProvider?.verifyAhead?.(lines, from, previousHmac) ?? lines.length
      ),
      warnAboutQuarantinedEntries: (
        channelId: string,
        archive: SessionArchiveHandle,
        quarantinedCount: number,
        loadedCount: number,
      ): void => this.warnAboutQuarantinedEntries(channelId, archive, quarantinedCount, loadedCount),
      recordIntegrityFailure: (event: SessionIntegrityFailureEvent): void => this.recordIntegrityFailure(event),
    };
  }

  loadChannelChain(archives: readonly SessionArchiveHandle[]): ChannelCache {
    return loadJournalArchiveChain(this.chainContext(), archives);
  }

  readJournalEntries(archive: SessionArchiveHandle): JournalEntry[] {
    const { entries, quarantined } = this.archivePort.readJournalFile(archive);
    if (quarantined.length > 0) {
      this.warnAboutQuarantinedEntries(archive.channelId, archive, quarantined.length, entries.length);
    }
    return entries;
  }

  rewriteJournalEntries(archive: SessionArchiveHandle, entries: readonly JournalEntry[]): JournalEntry[] {
    const rewritten: JournalEntry[] = [];
    let previousHmac: string | null = null;
    for (const entry of entries) {
      const { _hmac, _hmacKeyVersion, ...unsigned } = entry;
      if (!this.integrityProvider) {
        rewritten.push(unsigned);
        continue;
      }
      const signed = this.integrityProvider.sign(unsigned, previousHmac);
      rewritten.push(signed);
      previousHmac = signed._hmac ?? previousHmac;
    }
    this.archivePort.writeJournalFile(archive, rewritten);
    return rewritten;
  }

  rewriteJournalEntryChain(
    archives: readonly SessionArchiveHandle[],
    entriesByArchive: readonly (readonly JournalEntry[])[],
    renewLease?: () => void,
  ): JournalEntry[][] {
    return rewriteJournalArchiveChain(
      this.archivePort,
      this.integrityProvider,
      archives,
      entriesByArchive,
      renewLease,
    );
  }

  readJournalEntryChain(archives: readonly SessionArchiveHandle[]): JournalEntry[][] {
    this.archivePort.assertJournalChainReadable(archives);
    return archives.map(archive => this.readJournalEntries(archive));
  }

  backfillTranscriptProjectionFromDisk(params: {
    transcriptProjection: TranscriptProjectionPort | null;
    channelIndex: Map<string, ChannelIndexEntry>;
    sessionsDir: string;
  }): void {
    if (!params.transcriptProjection) return;

    for (const [channelId, indexEntry] of params.channelIndex.entries()) {
      const expectedCount = typeof indexEntry.messageCount === 'number' ? indexEntry.messageCount : 0;
      const projectedCount = params.transcriptProjection.countProjectedMessages(channelId);
      if (expectedCount <= 0) {
        if (projectedCount > 0) {
          params.transcriptProjection.replaceChannelEntries(channelId, []);
        }
        continue;
      }
      if (projectedCount === expectedCount) continue;

      const filePaths = indexEntry.filenames.map(filename => join(params.sessionsDir, filename));
      if (filePaths.some(filePath => !existsSync(filePath))) {
        params.transcriptProjection.markProjectionDrift(
          channelId,
          'One or more indexed L0 session segments are missing',
        );
        continue;
      }

      try {
        const loaded = this.loadChannelChain(
          filePaths.map(filePath => this.openArchive(indexEntry.channelId ?? channelId, filePath)),
        );
        const expectedProjectedCount = loaded.entries.filter(entry => !isCogSecTombstoneSessionEntry(entry)).length;
        if (projectedCount === expectedProjectedCount) {
          continue;
        }
        params.transcriptProjection.replaceChannelEntries(channelId, loaded.entries);
      } catch (error) {
        params.transcriptProjection.markProjectionDrift(channelId, toErrorMessage(error));
        if (!this.transcriptProjectionFailureLogged) {
          this.transcriptProjectionFailureLogged = true;
          log.warn('Transcript projection backfill failed; canonical archive remains authoritative', {
            channelId,
            error: toErrorMessage(error),
          });
        }
      }
    }
  }

  indexSessionEntry(entry: SessionEntry, transcriptProjection: TranscriptProjectionPort | null): void {
    if (!transcriptProjection) return;

    try {
      transcriptProjection.upsertSessionEntry(entry);
    } catch (error) {
      // A synchronously-failing tombstone index is a failed redaction
      // propagation: mark fail-closed 'redaction' drift (bead 6oott).
      transcriptProjection.markProjectionDrift(
        entry.channelId,
        toErrorMessage(error),
        isCogSecTombstoneSessionEntry(entry) ? 'redaction' : 'sync',
      );
      if (!this.transcriptProjectionFailureLogged) {
        this.transcriptProjectionFailureLogged = true;
        log.warn('Transcript projection write failed; canonical archive append remains authoritative', {
          channelId: entry.channelId,
          messageId: entry.id,
          error: toErrorMessage(error),
        });
      }
    }
  }

  writeJournalEntry(params: {
    cache: ChannelCache;
    archive: SessionArchiveHandle;
    journal: JournalEntry;
  }): void {
    this.archivePort.assertJournalChainReadable(
      params.cache.archivePaths.map(filePath => this.openArchive(params.cache.channelId, filePath)),
    );
    const previousHmac = params.cache.lastHmac;
    let signed = params.journal;
    let nextHmac = previousHmac;
    if (this.integrityProvider) {
      try {
        signed = this.integrityProvider.sign(signed, previousHmac);
        nextHmac = signed._hmac ?? previousHmac;
      } catch (error) {
        throw new Error(
          `Session integrity signing failed: ${toErrorMessage(error)}`,
        );
      }
    }

    this.archivePort.appendJournalEntry(params.archive, signed);
    applyJournalState(params.cache, signed);
    if (signed.type === 'compaction') {
      params.cache.compactionArchivePaths.add(this.archivePort.resolveArchivePath(params.archive));
    }
    params.cache.lastHmac = nextHmac;
  }

  readRecentEntriesFromTail(
    archive: SessionArchiveHandle,
    limit: number,
    tombstones: ReadonlySet<string> = new Set(),
  ): SessionEntry[] {
    return this.readRecentEntriesFromTailChain([archive], limit, tombstones);
  }

  readRecentEntriesFromTailChain(
    archives: readonly SessionArchiveHandle[],
    limit: number,
    tombstones: ReadonlySet<string> = new Set(),
  ): SessionEntry[] {
    return readRecentEntriesFromJournalArchiveChain(this.chainContext(), archives, limit, tombstones);
  }

  readEntriesInRangeFromChain(
    archives: readonly SessionArchiveHandle[],
    startId: number,
    endId: number,
    newestId: number,
    tombstones: ReadonlySet<string> = new Set(),
  ): SessionEntry[] {
    return readEntriesInRangeFromJournalArchiveChain(
      this.chainContext(),
      archives,
      startId,
      endId,
      newestId,
      tombstones,
    );
  }

  readTurnTombstoneAuthorityFromChain(
    archives: readonly SessionArchiveHandle[],
    conservativeBaseline: ReadonlySet<string> = new Set(),
  ): { archiveFingerprint: string; tombstones: Set<string> } | null {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const beforeFingerprint = this.fingerprintArchiveChain(archives);
      if (!beforeFingerprint) return null;
      const actions: Array<{
        id: number;
        archiveIndex: number;
        targetId: string;
        action: 'redact' | 'restore';
        verified: boolean;
      }> = [];
      let scanTrusted = true;

      for (let archiveIndex = 0; archiveIndex < archives.length; archiveIndex += 1) {
        const archive = archives[archiveIndex]!;
        const previousArchiveHmac = archiveIndex > 0
          ? this.archivePort.readJournalTailEntries(archives[archiveIndex - 1]!, {
            messageLimit: 1,
            includeBoundaryEntry: false,
          }).entries.at(-1)?._hmac ?? null
          : null;
        const result = this.archivePort.readJournalMatchingEntriesBackward(archive, {
          limit: Number.MAX_SAFE_INTEGER,
          matches: entry => journalToTurnTombstoneEntry(entry) !== null,
        });
        if (result.quarantined.length > 0) {
          this.warnAboutQuarantinedEntries(
            archive.channelId,
            archive,
            result.quarantined.length,
            result.matches.length,
          );
          scanTrusted = false;
          break;
        }
        for (const match of result.matches) {
          const previousHmacCandidates = [match.previousHmac];
          if (match.previousHmac === null && previousArchiveHmac !== null) {
            previousHmacCandidates.push(previousArchiveHmac);
          }
          const normalized = this.verifyAndNormalizeEntry(match.entry, previousHmacCandidates);
          const tombstone = journalToTurnTombstoneEntry(normalized.entry);
          if (!tombstone) continue;
          actions.push({
            id: tombstone.id,
            archiveIndex,
            targetId: tombstone.targetId,
            action: tombstone.action,
            verified: normalized.verified,
          });
        }
      }

      const afterFingerprint = this.fingerprintArchiveChain(archives);
      if (beforeFingerprint !== afterFingerprint) {
        if (attempt === 0) continue;
        throw new Error(
          `L0 session ${archives.at(-1)?.channelId ?? 'unknown'} changed repeatedly while reading tombstone authority`,
        );
      }
      if (!scanTrusted || !afterFingerprint) return null;

      const tombstones = new Set(conservativeBaseline);
      actions.sort((left, right) => left.id - right.id || left.archiveIndex - right.archiveIndex);
      for (const action of actions) {
        if (action.action === 'redact') {
          // An invalid redaction may over-hide data, but must never reveal it.
          tombstones.add(action.targetId);
        } else if (action.verified) {
          // Only an authenticated restore may remove privacy authority.
          tombstones.delete(action.targetId);
        }
      }
      return { archiveFingerprint: afterFingerprint, tombstones };
    }
    return null;
  }

  /**
   * Reads and checks each summary and the line before it, whose signature may be
   * too damaged for a line to be signed against it. A broken line or a failed
   * check leaves it to the full load to fence the summary and report the
   * incident. Other lines are not checked here: only the next full load reports
   * one that was changed by hand.
   * The index knows the files without a summary, but only for the state it was
   * made from; after any change each of them may have got one.
   */
  readCompactionSummariesFromChain(
    archives: readonly SessionArchiveHandle[],
    indexEntry: ChannelIndexEntry,
  ): Pick<ChannelCache, 'archiveFingerprint' | 'compactions'> {
    for (let attempt = 0; ; attempt += 1) {
      const beforeFingerprint = this.fingerprintArchiveChain(archives);
      const isIndexed = beforeFingerprint === indexEntry.archiveFingerprint;
      const compactions: CompactionSummary[] = [];
      let scanTrusted = true;
      let isBeforeSummary = false;
      const matches = (entry: JournalEntry): boolean => {
        const isSummary = entry.type === 'compaction';
        const isNeeded = isSummary || isBeforeSummary;
        isBeforeSummary = isSummary;
        return isNeeded;
      };
      for (let archiveIndex = archives.length - 1; scanTrusted && archiveIndex >= 0; archiveIndex -= 1) {
        const archive = archives[archiveIndex]!;
        const filename = basename(this.archivePort.resolveArchivePath(archive));
        if (isIndexed && !indexEntry.compactionFilenames?.includes(filename)) {
          isBeforeSummary = false;
          continue;
        }
        const found = this.archivePort.readJournalMatchingEntriesBackward(archive, {
          limit: Number.MAX_SAFE_INTEGER,
          matches,
          previousFileHmac: previousArchiveHmac({ archivePort: this.archivePort }, archives, archiveIndex),
        });
        scanTrusted = found.quarantined.length === 0 && found.matches.every(match => (
          this.verifyAndNormalizeEntry(match.entry, [match.previousHmac]).verified
        ));
        for (const { entry } of found.matches) {
          const summary = journalToCompactionSummary(entry);
          if (summary) compactions.push(summary);
        }
      }
      const archiveFingerprint = this.fingerprintArchiveChain(archives);
      if (beforeFingerprint !== archiveFingerprint) {
        if (attempt === 0) continue;
        throw new Error(
          `L0 session ${archives.at(-1)?.channelId ?? 'unknown'} changed repeatedly while reading compactions`,
        );
      }
      return scanTrusted
        ? { archiveFingerprint, compactions: compactions.reverse() }
        : this.loadChannelChain(archives);
    }
  }

  /** Newest first over every rolled segment; older ones are read only while more is wanted. */
  findLatestEntries(
    archives: readonly SessionArchiveHandle[],
    predicate: (entry: SessionEntry) => boolean,
    limit: number,
    stopBeforeTimestamp?: number,
  ): SessionEntry[] | null {
    this.archivePort.assertJournalChainReadable(archives);
    const found: SessionEntry[] = [];
    const window = { startReached: false };
    for (
      let archiveIndex = archives.length - 1;
      archiveIndex >= 0 && found.length < limit && !window.startReached;
      archiveIndex -= 1
    ) {
      const archive = archives[archiveIndex]!;
      const result = this.archivePort.readJournalMatchingEntriesBackward(archive, {
        limit: limit - found.length,
        ...(stopBeforeTimestamp !== undefined
          ? {
            stopAfter: (entry) => {
              window.startReached = entry.timestamp < stopBeforeTimestamp;
              return window.startReached;
            },
          }
          : {}),
        matches: (entry) => {
          const message = journalToSessionEntry(entry);
          return message !== null && predicate(message);
        },
      });
      if (result.quarantined.length > 0) {
        this.warnAboutQuarantinedEntries(archive.channelId, archive, result.quarantined.length, result.matches.length);
      }
      for (const match of result.matches) {
        // Only the first segment may start from nothing; accepting that later
        // on would let a copy of the session's first row pass as history.
        const previousHmac = match.previousHmac === null && archiveIndex > 0
          ? previousArchiveHmac({ archivePort: this.archivePort }, archives, archiveIndex)
          : match.previousHmac;
        const normalized = this.verifyAndNormalizeEntry(match.entry, [previousHmac]);
        if (!normalized.verified) return null;
        const message = journalToSessionEntry(normalized.entry);
        if (message && predicate(message)) found.push(message);
      }
    }
    return found;
  }

  findEntriesInRange(
    archive: SessionArchiveHandle,
    startId: number,
    endId: number,
  ): SessionEntry[] | null {
    const limit = Math.max(0, endId - startId + 1);
    if (limit <= 0) return [];
    const result = this.archivePort.readJournalMatchingEntriesBackward(archive, {
      limit,
      stopAfter: entry => entry.id < startId,
      matches: (entry) => {
        const message = journalToSessionEntry(entry);
        return message !== null && message.id >= startId && message.id <= endId;
      },
    });
    if (result.quarantined.length > 0) {
      this.warnAboutQuarantinedEntries(
        archive.channelId,
        archive,
        result.quarantined.length,
        result.matches.length,
      );
    }
    const found: SessionEntry[] = [];
    for (const match of result.matches) {
      const normalized = this.verifyAndNormalizeEntry(match.entry, [match.previousHmac]);
      if (!normalized.verified) return null;
      const message = journalToSessionEntry(normalized.entry);
      if (message && message.id >= startId && message.id <= endId) found.push(message);
    }
    return found.sort((left, right) => left.id - right.id);
  }

  readEntriesBefore(
    archives: readonly SessionArchiveHandle[],
    beforeId: number,
    limit: number,
    tombstones: ReadonlySet<string> = new Set(),
  ): SessionEntry[] {
    const scan = this.scanEntriesBefore(archives, beforeId, limit, tombstones);
    let step = scan.next();
    while (!step.done) {
      step = scan.next(this.archivePort.readJournalEntriesBefore(step.value.archive, step.value.options));
    }
    return step.value;
  }

  async readEntriesBeforeAsync(
    archives: readonly SessionArchiveHandle[],
    beforeId: number,
    limit: number,
    tombstones: ReadonlySet<string> = new Set(),
  ): Promise<SessionEntry[]> {
    const scan = this.scanEntriesBefore(archives, beforeId, limit, tombstones);
    let step = scan.next();
    while (!step.done) {
      step = scan.next(await this.archivePort.readJournalEntriesBeforeAsync(step.value.archive, step.value.options));
    }
    return step.value;
  }

  /**
   * The page before an entry id, over every rolled segment. Withdrawn lines do
   * not count, so it reads on behind them until the page is full.
   */
  private *scanEntriesBefore(
    archives: readonly SessionArchiveHandle[],
    beforeId: number,
    limit: number,
    tombstones: ReadonlySet<string>,
  ): Generator<EntriesBeforeRequest, SessionEntry[], ReadJournalBeforeResult> {
    this.archivePort.assertJournalChainReadable(archives);
    const messageLimit = tombstones.size > 0
      ? Math.max(limit * 4, limit + tombstones.size * 4)
      : limit;
    let page: SessionEntry[] = [];
    let cursor = beforeId;
    for (;;) {
      const messages = yield* this.scanMessagesBefore(archives, cursor, messageLimit);
      page = [...applyTurnTombstonesToSessionEntries(messages, tombstones), ...page];
      if (page.length >= limit || messages.length < messageLimit) return page.slice(-limit);
      cursor = messages[0]!.id;
    }
  }

  /**
   * The messages before an entry id, withdrawn ones too. Yields one segment
   * read at a time, newest first, until there are enough; the caller performs
   * it, so the synchronous and the cooperative reader share this one scan.
   */
  private *scanMessagesBefore(
    archives: readonly SessionArchiveHandle[],
    beforeId: number,
    limit: number,
  ): Generator<EntriesBeforeRequest, SessionEntry[], ReadJournalBeforeResult> {
    const integrityProvider = this.integrityProvider;
    let entries: JournalEntry[] = [];
    // What the oldest entry read so far chains to when nothing precedes it in its own segment.
    let segmentPreviousHmac: string | null = null;
    let remainingMessages = limit;
    for (let archiveIndex = archives.length - 1; archiveIndex >= 0 && remainingMessages > 0; archiveIndex -= 1) {
      const archive = archives[archiveIndex]!;
      segmentPreviousHmac = previousArchiveHmac({ archivePort: this.archivePort }, archives, archiveIndex);
      const window = yield {
        archive,
        options: {
          beforeId,
          messageLimit: remainingMessages,
          includeBoundaryEntry: true,
          previousFileHmac: segmentPreviousHmac,
          ...(integrityProvider
            ? {
              trustSeekEntry: (entry: JournalEntry, previousHmac: string | null): boolean => (
                integrityProvider.verify(entry, previousHmac).verified === true
              ),
            }
            : {}),
        },
      };
      if (window.quarantined.length > 0) {
        this.warnAboutQuarantinedEntries(
          archive.channelId,
          archive,
          window.quarantined.length,
          window.entries.length,
        );
      }
      entries = [...window.entries, ...entries];
      remainingMessages -= window.entries.filter(entry => entry.type === 'message').length;
    }

    const messageIndexes: number[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      if (entries[index]?.type === 'message') messageIndexes.push(index);
    }
    if (messageIndexes.length === 0) return [];

    const oldestMessageIndex = messageIndexes[Math.max(0, messageIndexes.length - limit)]!;
    const previousHmac = oldestMessageIndex > 0
      ? entries[oldestMessageIndex - 1]!._hmac ?? null
      : segmentPreviousHmac;

    const messages: SessionEntry[] = [];
    let verificationFailed = false;
    for (const normalized of normalizeConsecutiveEntries(
      this.chainContext(),
      entries.slice(oldestMessageIndex),
      previousHmac,
    )) {
      verificationFailed = verificationFailed || !normalized.verified;
      const message = journalToSessionEntry(normalized.entry);
      if (message) messages.push(message);
    }

    // A boundary-backed partial chain cannot safely distinguish a tampered
    // boundary/window from a key transition. Replay the canonical archive so
    // integrity normalization remains byte-identical to full history reads —
    // and replay even when the window already started at the archive beginning.
    // Unlike the tail reader, this window is never coverage-equivalent to a full
    // load: it is capped at `beforeId`, so its own tally would understate a
    // failure run that continues past the cursor. Replaying gets both the
    // canonical incident and the collapsed rendering (bead g59z). The extra
    // verification pass only happens on the rare detected-failure path.
    if (verificationFailed) {
      const loaded = this.loadChannelChain(archives);
      return loaded.entries.filter(entry => entry.id < beforeId).slice(-limit);
    }
    return messages;
  }
}
