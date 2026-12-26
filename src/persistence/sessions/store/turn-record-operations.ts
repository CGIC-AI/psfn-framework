import { createHash } from 'node:crypto';
import type { SessionEntry } from '../../../core/session/types.js';
import { shouldPersistSessionChannel } from '../../../core/session/session-channel-persistence.js';
import { resolveSessionEntryTurnContext } from '../../../core/session/turn-provenance.js';
import {
  isTurnRecordRecoveryEvidenceError,
  type CorruptTurnRecordRecoveryEvidenceSkip,
} from '../../../core/agent/background-work/recovery-contract.js';
import type { TurnRecord } from '../../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { journalToTurnTombstoneEntry } from '../../journals/journal-utils.js';
import { readTurnTombstoneAuthoritySnapshot } from '../turn-tombstone-authority.js';
import { createCorruptTurnRecordRecoveryEvidence } from '../background-work-handoff-recovery-owner-evidence.js';
import { fingerprintJournalArchiveGenerationIdentity } from './journal-chain-runtime.js';
import {
  isRedactedContent,
  slimTurnRecordSessionEntriesForAppend,
  resolveTurnRecordSessionEntries,
  type SessionEntryRangeResolver,
} from '../turn-record-session-refs.js';
import { turnRecordChatChannelId } from '../turn-record-rows.js';
import { slimTurnRecordMemoryCandidatesForAppend } from '../turn-record-memory-refs.js';
import type {
  StoredTurnRecord,
  TurnRecordChat,
  TurnRecordIdentityLookup,
  TurnRecordPage,
  TurnRecordPageCursor,
  TurnRecordPlace,
  TurnRecordRecoveryScanOptions,
  TurnRecordStorePort,
  TurnRecordText,
  TurnRecordUsageRecord,
} from '../turn-record-store-port.js';
import type { TurnRecordEligibilityFencePort } from '../turn-record-eligibility-fence-port.js';
import {
  selectEligibleTurnRecordSnapshotEntries,
  sessionEntrySnapshotMatches,
  sourceChannelsToLookUp,
  TurnRecordEligibilitySnapshotChangedError,
  TurnRecordEligibilitySnapshotInvalidError,
  type SourceTurnRecordEligibility,
  type SourceTurnRecordEligibilityKind,
} from '../turn-record-eligibility-snapshot.js';

import {
  normalizeOptionalNonNegativeNumber,
  type ChannelCache,
  type ChannelIndexEntry,
} from '../store-primitives.js';
import type { ResolvedIndexedSession } from './channel-index.js';
import type { SessionJournalRuntime } from './journal-runtime.js';
import {
  TurnRecordReadTelemetryWindow,
  type TurnRecordReadWindowProvenance,
} from './turn-record-read-telemetry.js';

const log = createComponentLogger('SessionStore');

/** Hard bound preventing a post-turn effect from turning one session into an unbounded lock set. */
export const MAX_TURN_RECORD_ELIGIBILITY_SNAPSHOT_FENCES = 512;

/**
 * Shared L0 authority scan budget: the recovery path and the off-primary
 * startup priming in startup-tombstone-authority.ts run the same forked worker
 * over the same journals, so they share one bound rather than drifting.
 */
export const RECOVERY_AUTHORITY_LIMITS = Object.freeze({
  cacheOwners: 8,
  maxActionBytes: 256 * 1024,
  maxActions: 4_096,
  maxResultBytes: 2 * 1024 * 1024,
  maxRowBytes: 32 * 1024 * 1024,
  maxTombstones: 4_096,
  scanChunkBytes: 64 * 1024,
});

export interface SessionTurnRecordOperationsContext {
  readonly sessionsDir: string;
  readonly journalRuntime: SessionJournalRuntime;
  readonly turnRecordStore: TurnRecordStorePort;
  readonly turnRecordEligibilityFence: TurnRecordEligibilityFencePort | null;
  readonly recoveryAuthoritySnapshotHook:
    | ((ownerSessionId: string) => void | Promise<void>)
    | undefined;
  isCorruptRecoveryOwnerRetired(skip: CorruptTurnRecordRecoveryEvidenceSkip): boolean;
  resolveSessionId(channelId: string): string | null;
  resolveExistingSession(channelId: string): ResolvedIndexedSession | null;
  getChannelIndexEntry(sessionId: string): ChannelIndexEntry | undefined;
  getLoadedCache(channelId: string): ChannelCache | undefined;
  resolveJournalAuthoritativeTurnTombstones(params: {
    sessionId: string;
    channelId: string;
    filePaths: readonly string[];
    cache?: ChannelCache;
  }): ReadonlySet<string>;
  getEntriesInRange(channelId: string, startId: number, endId: number): SessionEntry[];
  refreshChannelIndexFromDisk(): void;
  assertSessionWritable(sessionId: string, channelId: string): void;
}

export class SessionTurnRecordOperations {
  private readonly recoveryTombstoneAuthority = new Map<string, {
    archiveFingerprint: string;
    baselineFingerprint: string;
    tombstones: Set<string>;
  }>();

  constructor(private readonly context: SessionTurnRecordOperationsContext) {}

  async appendTurnRecord(record: TurnRecord): Promise<void> {
    await this.withTurnRecordEligibilityMutationFence(
      record.sessionId ?? record.channelId,
      record.turnId,
      async () => {
        this.context.assertSessionWritable(record.sessionId ?? record.channelId, record.channelId);
        await this.context.turnRecordStore.appendTurnRecord(
          slimTurnRecordMemoryCandidatesForAppend(
            slimTurnRecordSessionEntriesForAppend(record),
          ),
          () => this.readChatOf(record),
        );
      },
    );
  }

  /** What the chat holds of a turn's messages at this moment. */
  private readChatOf(record: TurnRecord): TurnRecordChat {
    const chatChannelId = turnRecordChatChannelId(record);
    const live = this.readChatAround([record]);
    return {
      channelId: this.context.resolveExistingSession(chatChannelId)?.channelId ?? null,
      texts: new Map(messageEntryIds(record)
        .flatMap(id => live(chatChannelId, id, id))
        .filter(entry => !isRedactedContent(entry.content))
        .map(entry => [entry.id, entry.content])),
    };
  }

  /**
   * The chat around the messages of these turns, read once for all of them and
   * without the rest of the conversation.
   */
  private readChatAround(records: readonly TurnRecord[]): SessionEntryRangeResolver {
    const idsByChannel = new Map<string, number[]>();
    for (const record of records) {
      const channelId = turnRecordChatChannelId(record);
      idsByChannel.set(channelId, [...idsByChannel.get(channelId) ?? [], ...messageEntryIds(record)]);
    }
    const chats = new Map([...idsByChannel].map(([channelId, ids]) => [
      channelId,
      ids.length === 0 ? [] : this.context.getEntriesInRange(channelId, Math.min(...ids), Math.max(...ids)),
    ]));
    return (channelId, minId, maxId) => (
      (chats.get(channelId) ?? []).filter(({ id }) => id >= minId && id <= maxId)
    );
  }

  /**
   * The turns withdrawn from a session, without reading its conversation. Null
   * when there is no such session.
   */
  private withdrawnTurnsOf(sessionId: string): ReadonlySet<string> | null {
    this.context.refreshChannelIndexFromDisk();
    const session = this.context.resolveExistingSession(sessionId);
    return session && this.context.resolveJournalAuthoritativeTurnTombstones({
      ...session,
      cache: this.context.getLoadedCache(sessionId),
    });
  }

  async withSourceTurnRecordEligibilityFence<T>(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!sourceChannelId.trim()) {
      throw new Error('TurnRecord eligibility fence sourceChannelId cannot be empty');
    }
    if (!this.context.turnRecordEligibilityFence) {
      throw new Error('TurnRecord eligibility fence is not configured');
    }
    await this.context.turnRecordStore.awaitCovered([sourceChannelId], signal);
    return this.context.turnRecordEligibilityFence.withTurnRecordEligibilityFence({
      logicalSessionId,
      turnId,
    }, operation, { signal });
  }

  /**
   * Captures a bounded content window, locks every TurnID represented in that
   * window plus the required source IDs, then re-reads and validates the exact
   * snapshot before exposing it to a durable effect.
   */
  async withStableTurnRecordEligibilitySnapshot<T>(
    logicalSessionId: string,
    requiredTurnIds: readonly string[],
    readSnapshot: () => SessionEntry[],
    operation: (entries: readonly SessionEntry[]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const normalizedSessionId = logicalSessionId.trim();
    if (!normalizedSessionId) {
      throw new TurnRecordEligibilitySnapshotInvalidError(
        'TurnRecord eligibility snapshot logicalSessionId cannot be empty',
      );
    }
    if (!this.context.turnRecordEligibilityFence) {
      throw new TurnRecordEligibilitySnapshotInvalidError(
        'TurnRecord eligibility fence is not configured',
      );
    }

    const initial = readSnapshot();
    const normalizedRequiredTurnIds: string[] = [];
    const turnIds = new Set<string>();
    for (const turnId of requiredTurnIds) {
      const normalized = turnId.trim();
      if (!normalized) {
        throw new TurnRecordEligibilitySnapshotInvalidError(
          'TurnRecord eligibility snapshot required TurnID cannot be empty',
        );
      }
      normalizedRequiredTurnIds.push(normalized);
      turnIds.add(normalized);
    }
    for (const entry of initial) turnIds.add(resolveSessionEntryTurnContext(entry).turnId);
    if (turnIds.size === 0) {
      throw new TurnRecordEligibilitySnapshotInvalidError(
        'TurnRecord eligibility snapshot must contain at least one TurnID',
      );
    }
    if (turnIds.size > MAX_TURN_RECORD_ELIGIBILITY_SNAPSHOT_FENCES) {
      throw new TurnRecordEligibilitySnapshotInvalidError(
        `TurnRecord eligibility snapshot exceeds ${MAX_TURN_RECORD_ELIGIBILITY_SNAPSHOT_FENCES} TurnIDs`,
      );
    }

    await this.context.turnRecordStore.awaitCovered(sourceChannelsToLookUp(initial), signal);
    return this.context.turnRecordEligibilityFence.withTurnRecordEligibilityFences(
      [...turnIds].map(turnId => ({ logicalSessionId: normalizedSessionId, turnId })),
      async () => {
        const current = readSnapshot();
        if (!sessionEntrySnapshotMatches(initial, current)) {
          throw new TurnRecordEligibilitySnapshotChangedError();
        }

        const eligibleEntries = await selectEligibleTurnRecordSnapshotEntries({
          entries: current,
          requiredTurnIds: normalizedRequiredTurnIds,
          lookupEligibility: turnIdsBySource => (
            this.lookupSourceTurnRecordEligibilityWindow(turnIdsBySource, normalizedSessionId, signal)
          ),
        });
        return operation(eligibleEntries);
      },
      { signal },
    );
  }

  async withTurnRecordEligibilityMutationFence<T>(
    logicalSessionId: string,
    turnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!this.context.turnRecordEligibilityFence) return operation();
    return this.context.turnRecordEligibilityFence.withTurnRecordEligibilityFence({
      logicalSessionId,
      turnId,
    }, operation);
  }

  /**
   * Reconstruct L0-referenced session entries and redaction-gate the rendered
   * view (bead psfn-framework-9ree) at the persistence read boundary, so every
   * consumer above the store sees fully inline, journal-current records. Pre-9ree
   * "old fat" records (inline recentEntries, no ref) are redaction-gated against
   * L0 here too (bead psfn-framework-hgw3.10); id-backed heal-drops emit
   * structured telemetry via emitRecentEntryHealDrop. The captured provider wire
   * body is withheld here if a source L0 entry it embedded was redacted/removed
   * (bead psfn-framework-eb14), emitting telemetry via emitWireBodyWithheld.
   *
   * All records of ONE bounded read share a single telemetry window (bead
   * psfn-framework-ylu4i), so a page that legitimately touches thousands of
   * old-fat / ref-missing rows emits O(1) truthful aggregates instead of one
   * info event per row. Any thrown resolver error propagates untouched after
   * the partial window is flushed as `windowCompleted: false`.
   */
  private resolveTurnRecordSessionRefsInWindow(
    records: readonly TurnRecord[],
    live: SessionEntryRangeResolver,
    provenance: TurnRecordReadWindowProvenance,
    outcome?: { readonly exhausted?: boolean },
  ): TurnRecord[] {
    const window = new TurnRecordReadTelemetryWindow(provenance);
    let completed = false;
    try {
      const resolved = records.map((record) => {
        const next = resolveTurnRecordSessionEntries(
          record,
          live,
          window.onHealDrop,
          window.onWireBodyWithheld,
          window.onMessageWithheld,
          window.onContinuityWithheld,
        );
        window.countResolvedRecord();
        return next;
      });
      completed = true;
      return resolved;
    } finally {
      window.flush({
        completed,
        ...(outcome?.exhausted === undefined ? {} : { exhausted: outcome.exhausted }),
      });
    }
  }

  /**
   * Turns out of the database with their texts, those the chat holds taken from
   * there. A message that is no longer in the chat is masked by the same gate as
   * ever; where neither the table nor the chat may answer, the one line of the
   * file does.
   */
  private async resolveStoredTurnRecords(
    stored: readonly StoredTurnRecord[],
    provenance: TurnRecordReadWindowProvenance,
    outcome?: { readonly exhausted?: boolean },
  ): Promise<TurnRecord[]> {
    const turns = stored.map(({ record }) => record);
    let live = this.readChatAround(turns);
    const fromFile = new Map<StoredTurnRecord, TurnRecord>();
    for (const turn of stored) {
      // A recorded message is never empty: this one is unknown, and not withheld.
      const gated = resolveTurnRecordSessionEntries(withTexts(turn, live), live);
      if (gated.userMessage.content !== '' && gated.assistantMessage?.content !== '') continue;
      fromFile.set(turn, await this.context.turnRecordStore.readFullTurnRecord(turn.record.channelId, turn));
    }
    // A message may have been taken out of the chat while a file was read.
    if (fromFile.size > 0) live = this.readChatAround(turns);
    return this.resolveTurnRecordSessionRefsInWindow(
      stored.map(turn => withTexts(turn, live, fromFile.get(turn))),
      live,
      provenance,
      outcome,
    );
  }

  /** The record of a turn with its texts. Null when there is none, or more than one. */
  async findTurnRecord(channelId: string, turnId: string): Promise<TurnRecord | null> {
    const sessionId = this.context.resolveSessionId(channelId) ?? channelId;
    const lookup = await this.context.turnRecordStore.lookupTurnRecord(sessionId, turnId);
    if (lookup.kind !== 'unique') return null;
    const [found] = await this.resolveStoredTurnRecords(
      [lookup.record],
      { readOperation: 'findTurnRecord', channelId },
    );
    return found!;
  }

  private async resolveEligibleSourceTurnRecord(
    sourceChannelId: string,
    ownerSessionId: string | null,
    stored: StoredTurnRecord,
    purpose?: 'scratch_reflection_intention',
  ): Promise<TurnRecord | null> {
    const { record } = stored;
    const declaredOwnerSessionId = record.sessionId ?? sourceChannelId;
    if (ownerSessionId !== null && declaredOwnerSessionId !== ownerSessionId.trim()) return null;
    const withdrawn = this.withdrawnTurnsOf(declaredOwnerSessionId);
    if (withdrawn?.has(record.turnId)) return null;
    // Scratch intention hooks consume their durable TurnRecord without an L0 window.
    if (withdrawn === null && (
      purpose !== 'scratch_reflection_intention'
      || shouldPersistSessionChannel(declaredOwnerSessionId)
      || this.context.getChannelIndexEntry(declaredOwnerSessionId) !== undefined
      || declaredOwnerSessionId !== sourceChannelId
      || record.status !== 'completed'
      || record.userMessage.sessionEntryId !== undefined
      || record.assistantMessage?.sessionEntryId !== undefined
    )) return null;
    const [eligible] = await this.resolveStoredTurnRecords(
      [stored],
      { readOperation: 'resolveEligibleSourceTurnRecord', channelId: sourceChannelId },
    );
    return eligible!;
  }

  /**
   * Resolves the sole eligible durable owner for an exact physical source and
   * turn. Recovery callers do not yet know the logical owner, so this lookup
   * derives it from the canonical record while preserving the same duplicate
   * and tombstone fences used by background work. Null means no record exists;
   * an existing ambiguous or ineligible source fails closed.
   */
  async findUniqueSourceTurnRecord(
    sourceChannelId: string,
    turnId: string,
  ): Promise<TurnRecord | null> {
    const source = requireSourceTurn(sourceChannelId, turnId);
    const lookup = await this.context.turnRecordStore.lookupTurnRecord(source.channelId, source.turnId);
    if (lookup.kind === 'missing') return null;
    if (lookup.kind === 'duplicated') {
      throw new Error('Source TurnRecord is duplicated and cannot establish a recovery identity');
    }
    const eligible = await this.resolveEligibleSourceTurnRecord(source.channelId, null, lookup.record);
    if (!eligible) {
      throw new Error('Source TurnRecord is tombstoned, missing its owner, or belongs to another source');
    }
    return eligible;
  }

  async findEligibleSourceTurnRecord(
    sourceChannelId: string,
    ownerSessionId: string,
    turnId: string,
    signal?: AbortSignal,
  ): Promise<TurnRecord | null> {
    const eligibility = await this.lookupSourceTurnRecordEligibility(
      sourceChannelId,
      ownerSessionId,
      turnId,
      signal,
    );
    return eligibility.kind === 'eligible' ? eligibility.record : null;
  }

  async lookupSourceTurnRecordEligibility(
    sourceChannelId: string,
    ownerSessionId: string,
    turnId: string,
    signal?: AbortSignal,
    purpose?: 'scratch_reflection_intention',
  ): Promise<SourceTurnRecordEligibility> {
    if (!ownerSessionId.trim()) {
      throw new Error('Source TurnRecord eligibility requires an owner session id');
    }
    const source = requireSourceTurn(sourceChannelId, turnId);
    const lookup = await this.context.turnRecordStore.lookupTurnRecord(
      source.channelId,
      source.turnId,
      signal,
    );
    signal?.throwIfAborted();
    if (lookup.kind === 'missing') {
      // A turn without a record stays ineligible when its owner journal tombstoned it.
      const withdrawn = this.withdrawnTurnsOf(ownerSessionId.trim())?.has(source.turnId) ?? false;
      return { kind: withdrawn ? 'ineligible' : 'missing' };
    }
    if (lookup.kind === 'duplicated') return { kind: 'ineligible' };
    const record = await this.resolveEligibleSourceTurnRecord(
      source.channelId,
      ownerSessionId,
      lookup.record,
      purpose,
    );
    return record
      ? { kind: 'eligible', record }
      : { kind: 'ineligible' };
  }

  /**
   * The verdicts of {@link lookupSourceTurnRecordEligibility} for the turns of a
   * whole window, of whichever source channels, from one question. Nothing of
   * the records but their owner is needed for that.
   */
  private async lookupSourceTurnRecordEligibilityWindow(
    turnIdsBySource: ReadonlyMap<string, readonly string[]>,
    ownerSessionId: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, SourceTurnRecordEligibilityKind>>> {
    const owners = await this.context.turnRecordStore.lookupTurnRecordOwners(turnIdsBySource, signal);
    const withdrawn = this.withdrawnTurnsOf(ownerSessionId);
    const verdict = (turnId: string, lookup: TurnRecordIdentityLookup<string>): SourceTurnRecordEligibilityKind => {
      if (lookup.kind === 'duplicated' || withdrawn?.has(turnId)) return 'ineligible';
      if (lookup.kind === 'missing') return 'missing';
      return withdrawn !== null && lookup.record === ownerSessionId ? 'eligible' : 'ineligible';
    };
    return new Map([...owners].map(([sourceChannelId, lookups]) => [
      sourceChannelId,
      new Map([...lookups].map(([turnId, lookup]) => [turnId, verdict(turnId, lookup)])),
    ]));
  }

  async isSourceTurnRecordEligible(
    sourceChannelId: string,
    ownerSessionId: string,
    turnId: string,
  ): Promise<boolean> {
    const source = requireSourceTurn(sourceChannelId, turnId);
    const verdicts = await this.lookupSourceTurnRecordEligibilityWindow(
      new Map([[source.channelId, [source.turnId]]]),
      ownerSessionId.trim(),
    );
    return verdicts.get(source.channelId)?.get(source.turnId) === 'eligible';
  }

  /**
   * The latest `limit` turns that `isEligible`, oldest first. Turns that are not
   * do not count: a page made shorter by them would hide older ones.
   */
  private async readRecentStoredTurnRecords(
    channelId: string,
    limit: number,
    isEligible: (record: TurnRecord) => boolean,
  ): Promise<StoredTurnRecord[]> {
    const newestFirst: StoredTurnRecord[] = [];
    let before: TurnRecordPlace | undefined;
    for (;;) {
      const lines = await this.context.turnRecordStore.readTurnRecordsBackwards(channelId, limit, before);
      for (const line of lines) {
        const { record } = line;
        if (newestFirst.length < limit && record && isEligible(record)) newestFirst.push({ ...line, record });
      }
      if (newestFirst.length === limit || lines.length < limit) return newestFirst.reverse();
      before = lines.at(-1)!.place;
    }
  }

  /** The latest turns of a session that were not withdrawn. */
  private async readRecentSessionTurnRecords(channelId: string, limit: number): Promise<StoredTurnRecord[]> {
    if (limit <= 0) return [];
    const withdrawn = this.withdrawnTurnsOf(channelId);
    return this.readRecentStoredTurnRecords(
      this.context.resolveSessionId(channelId) ?? channelId,
      limit,
      record => !withdrawn?.has(record.turnId),
    );
  }

  /** The latest turns of a session as they were captured, prompts and all: each is read from its file. */
  async getRecentTurnRecords(channelId: string, limit: number): Promise<TurnRecord[]> {
    const stored = await this.readRecentSessionTurnRecords(channelId, limit);
    return this.readFullTurnRecords(channelId, limit, stored);
  }

  /** One of the latest `limit` turns of a session as it was captured; only that one is read from its file. */
  async findRecentTurnRecord(channelId: string, limit: number, turnId: string): Promise<TurnRecord | null> {
    const stored = await this.readRecentSessionTurnRecords(channelId, limit);
    const [found] = await this.readFullTurnRecords(
      channelId,
      limit,
      stored.filter(({ record }) => record.turnId === turnId).slice(0, 1),
    );
    return found ?? null;
  }

  private async readFullTurnRecords(
    channelId: string,
    limit: number,
    stored: readonly StoredTurnRecord[],
  ): Promise<TurnRecord[]> {
    const records: TurnRecord[] = [];
    for (const turn of stored) {
      records.push(await this.context.turnRecordStore.readFullTurnRecord(turn.record.channelId, turn));
    }
    return this.resolveTurnRecordSessionRefsInWindow(
      records,
      (chatChannelId, minId, maxId) => this.context.getEntriesInRange(chatChannelId, minId, maxId),
      { readOperation: 'getRecentTurnRecords', channelId, limit },
      { exhausted: records.length < limit },
    );
  }

  /**
   * Content-free deterministic-analytics read. Unlike getRecentTurnRecords,
   * this path never reconstructs session context or captured provider bodies,
   * so a metadata-only background task cannot resurrect, retain, or repeatedly
   * heal historical conversation content.
   */
  async getRecentTurnRecordUsage(channelId: string, limit: number): Promise<TurnRecordUsageRecord[]> {
    const stored = await this.readRecentSessionTurnRecords(channelId, limit);
    return stored.map(({ record }) => ({
      turnId: record.turnId,
      startedAt: record.startedAt,
      toolCalls: record.toolCalls.map(({ toolName, outcome, isError }) => ({
        toolName,
        ...(outcome ? { outcome } : {}),
        ...(isError === undefined ? {} : { isError }),
      })),
    }));
  }

  /** Tells whether the session a turn of this source channel belongs to still stands behind it. */
  private isSourceTurnLive(sourceChannelId: string): (record: TurnRecord) => boolean {
    const withdrawn = new Map<string, ReadonlySet<string> | null>();
    return ({ sessionId = sourceChannelId, turnId }) => {
      if (!withdrawn.has(sessionId)) withdrawn.set(sessionId, this.withdrawnTurnsOf(sessionId));
      const turns = withdrawn.get(sessionId);
      return turns != null && !turns.has(turnId);
    };
  }

  /**
   * Reads the turn records of an exact source channel without resolving it
   * through a logical-session alias. Introspection consent is channel-exact, so
   * routed sessions must use this path instead of widening a source-channel
   * decision to the whole logical session.
   */
  async getRecentSourceTurnRecords(sourceChannelId: string, limit: number): Promise<TurnRecord[]> {
    if (limit <= 0) return [];
    const stored = await this.readRecentStoredTurnRecords(
      sourceChannelId,
      limit,
      this.isSourceTurnLive(sourceChannelId),
    );
    return this.resolveStoredTurnRecords(
      stored,
      { readOperation: 'getRecentSourceTurnRecords', channelId: sourceChannelId, limit },
      { exhausted: stored.length < limit },
    );
  }

  /** The logical session that the latest turn of a source channel belongs to. */
  async findLatestSessionOfSource(sourceChannelId: string): Promise<string | undefined> {
    const [latest] = await this.readRecentStoredTurnRecords(
      sourceChannelId,
      1,
      this.isSourceTurnLive(sourceChannelId),
    );
    return latest?.record.sessionId;
  }

  private async isRecoveryTurnEligible(
    ownerSessionId: string,
    turnId: string,
    options: TurnRecordRecoveryScanOptions,
    retiredEvidenceChecks: Map<string, boolean>,
  ): Promise<boolean> {
    const limits = RECOVERY_AUTHORITY_LIMITS;
    const resolveEvidence = (): {
      archiveFingerprint: string;
      archives: ReturnType<SessionJournalRuntime['openArchive']>[];
      baselineFingerprint: string;
      baselineTombstones: Set<string>;
      channelId: string;
      filePaths: string[];
      sessionId: string;
    } | null => {
      this.context.refreshChannelIndexFromDisk();
      const resolved = this.context.resolveExistingSession(ownerSessionId);
      if (!resolved) return null;
      const indexed = this.context.getChannelIndexEntry(resolved.sessionId);
      const indexedCount = normalizeOptionalNonNegativeNumber(
        indexed?.activeTurnTombstoneCount,
      ) ?? 0;
      const baselineTombstones = new Set(indexed?.activeTurnTombstoneIds ?? []);
      if (baselineTombstones.size !== indexedCount) {
        throw this.recoveryAuthorityError(
          `Unsigned L0 index tombstone evidence is inconsistent for ${ownerSessionId}`,
        );
      }
      if (baselineTombstones.size > limits.maxTombstones) {
        throw this.recoveryAuthorityError(
          `L0 tombstone authority for ${ownerSessionId} exceeds `
          + `${limits.maxTombstones} retained ids`,
          'EOVERFLOW',
        );
      }
      const archives = resolved.filePaths.map(filePath => (
        this.context.journalRuntime.openArchive(resolved.channelId, filePath)
      ));
      const archiveFingerprint = this.context.journalRuntime.fingerprintArchiveChain(archives);
      if (!archiveFingerprint) return null;
      const baselineFingerprint = createHash('sha256')
        .update([...baselineTombstones].sort().join('\0'))
        .digest('hex');
      return {
        archiveFingerprint,
        archives,
        baselineFingerprint,
        baselineTombstones,
        channelId: resolved.channelId,
        filePaths: [...resolved.filePaths],
        sessionId: resolved.sessionId,
      };
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      options.signal?.throwIfAborted();
      const before = resolveEvidence();
      if (!before) return false;
      const corruptOwnerEvidence = createCorruptTurnRecordRecoveryEvidence(
        ownerSessionId,
        before.channelId,
        before.filePaths,
        fingerprintJournalArchiveGenerationIdentity(before.archiveFingerprint),
      );
      let retired = retiredEvidenceChecks.get(corruptOwnerEvidence.sourceFingerprint);
      if (retired === undefined) {
        retired = this.context.isCorruptRecoveryOwnerRetired(corruptOwnerEvidence);
        retiredEvidenceChecks.set(corruptOwnerEvidence.sourceFingerprint, retired);
      }
      if (retired) {
        const after = resolveEvidence();
        if (
          !after
          || after.sessionId !== before.sessionId
          || after.channelId !== before.channelId
          || after.archiveFingerprint !== before.archiveFingerprint
          || after.baselineFingerprint !== before.baselineFingerprint
        ) {
          if (attempt === 0) continue;
          throw this.recoveryAuthorityError(
            `L0 tombstone authority for ${ownerSessionId} changed repeatedly during recovery`,
            'ESTALE',
          );
        }
        options.onEvidenceOwnerSkipped?.({ ...corruptOwnerEvidence, retired: true });
        return false;
      }
      const cached = this.recoveryTombstoneAuthority.get(before.sessionId);
      if (
        cached?.archiveFingerprint === before.archiveFingerprint
        && cached.baselineFingerprint === before.baselineFingerprint
      ) {
        this.recoveryTombstoneAuthority.delete(before.sessionId);
        this.recoveryTombstoneAuthority.set(before.sessionId, cached);
        return !cached.tombstones.has(turnId);
      }

      let snapshot;
      try {
        snapshot = await readTurnTombstoneAuthoritySnapshot({
          channelId: before.channelId,
          ownerSessionId: before.sessionId,
          filePaths: before.filePaths,
          maxActionBytes: limits.maxActionBytes,
          maxActions: limits.maxActions,
          maxResultBytes: limits.maxResultBytes,
          maxRowBytes: limits.maxRowBytes,
          onSnapshot: async () => {
            await this.context.recoveryAuthoritySnapshotHook?.(ownerSessionId);
          },
          scanChunkBytes: limits.scanChunkBytes,
          signal: options.signal,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESTALE' && attempt === 0) continue;
        if (code === 'EBADMSG') {
          const after = resolveEvidence();
          if (
            !after
            || after.sessionId !== before.sessionId
            || after.channelId !== before.channelId
            || after.archiveFingerprint !== before.archiveFingerprint
            || after.baselineFingerprint !== before.baselineFingerprint
          ) {
            if (attempt === 0) continue;
            throw this.recoveryAuthorityError(
              `L0 tombstone authority for ${ownerSessionId} changed repeatedly during recovery`,
              'ESTALE',
            );
          }
          throw this.recoveryAuthorityError(
            `L0 tombstone authority for ${ownerSessionId} is structurally invalid`,
            'EBADMSG',
            corruptOwnerEvidence,
          );
        }
        throw error;
      }
      const after = resolveEvidence();
      if (
        !after
        || after.sessionId !== before.sessionId
        || after.channelId !== before.channelId
        || after.archiveFingerprint !== before.archiveFingerprint
        || after.baselineFingerprint !== before.baselineFingerprint
      ) {
        if (attempt === 0) continue;
        throw this.recoveryAuthorityError(
          `L0 tombstone authority for ${ownerSessionId} changed repeatedly during recovery`,
          'ESTALE',
        );
      }

      const tombstones = new Set(before.baselineTombstones);
      for (const action of snapshot.actions) {
        const normalized = this.context.journalRuntime.verifyAndNormalizeEntry(
          action.entry,
          [action.previousHmac],
        );
        const tombstone = journalToTurnTombstoneEntry(normalized.entry);
        if (!tombstone) {
          throw this.recoveryAuthorityError(
            `L0 authority action for ${ownerSessionId} is not a valid turn tombstone`,
            'EBADMSG',
            corruptOwnerEvidence,
          );
        }
        if (tombstone.action === 'redact' || !normalized.verified) {
          tombstones.add(tombstone.targetId);
        } else {
          tombstones.delete(tombstone.targetId);
        }
        if (tombstones.size > limits.maxTombstones) {
          throw this.recoveryAuthorityError(
            `L0 tombstone authority for ${ownerSessionId} exceeds `
            + `${limits.maxTombstones} retained ids`,
            'EOVERFLOW',
          );
        }
      }

      this.recoveryTombstoneAuthority.delete(before.sessionId);
      this.recoveryTombstoneAuthority.set(before.sessionId, {
        archiveFingerprint: before.archiveFingerprint,
        baselineFingerprint: before.baselineFingerprint,
        tombstones,
      });
      while (this.recoveryTombstoneAuthority.size > limits.cacheOwners) {
        const oldest = this.recoveryTombstoneAuthority.keys().next().value as string | undefined;
        if (!oldest) break;
        this.recoveryTombstoneAuthority.delete(oldest);
      }
      const stats = options.stats;
      if (stats) {
        stats.authorityActionsReturned = (stats.authorityActionsReturned ?? 0)
          + snapshot.stats.actionsReturned;
        stats.authorityBytesRead = (stats.authorityBytesRead ?? 0) + snapshot.stats.bytesRead;
        stats.authorityFilesScanned = (stats.authorityFilesScanned ?? 0)
          + snapshot.stats.filesScanned;
        stats.authorityMainMessageBytesRetained = 0;
        stats.authorityOwnersScanned = (stats.authorityOwnersScanned ?? 0) + 1;
        stats.authorityPeakOpenFilesOffPrimary = Math.max(
          stats.authorityPeakOpenFilesOffPrimary ?? 0,
          snapshot.stats.peakOpenFiles,
        );
        stats.authorityPeakCachedOwners = Math.max(
          stats.authorityPeakCachedOwners ?? 0,
          this.recoveryTombstoneAuthority.size,
        );
        stats.authorityPeakCachedTombstones = Math.max(
          stats.authorityPeakCachedTombstones ?? 0,
          ...[...this.recoveryTombstoneAuthority.values()].map(value => value.tombstones.size),
        );
        stats.authorityPeakResultBytes = Math.max(
          stats.authorityPeakResultBytes ?? 0,
          snapshot.stats.actionBytesReturned,
        );
        stats.authorityPeakRowBytesOffPrimary = Math.max(
          stats.authorityPeakRowBytesOffPrimary ?? 0,
          snapshot.stats.peakRowBytes,
        );
        stats.authorityRowsScanned = (stats.authorityRowsScanned ?? 0)
          + snapshot.stats.rowsScanned;
      }
      return !tombstones.has(turnId);
    }
    return false;
  }

  private recoveryAuthorityError(
    message: string,
    code?: string,
    corruptOwnerEvidence?: CorruptTurnRecordRecoveryEvidenceSkip,
  ): Error {
    const error = new Error(message) as NodeJS.ErrnoException & {
      corruptOwnerEvidence?: CorruptTurnRecordRecoveryEvidenceSkip;
    };
    error.name = 'TurnRecordRecoveryEvidenceError';
    if (code) error.code = code;
    if (corruptOwnerEvidence) error.corruptOwnerEvidence = corruptOwnerEvidence;
    return error;
  }

  /**
   * Bounded physical paging for introspection/metacognition.
   *
   * Tombstoned or missing-owner rows consume their physical page slot instead
   * of triggering overscan. `exhausted` and `nextCursor` therefore describe
   * the complete fixed persistence snapshot, even when every returned record
   * is filtered out. Shared refs and L0 session refs resolve only for the
   * retained rows in this one page.
   */
  async readSourceTurnRecordPage(
    sourceChannelId: string,
    limit: number,
    cursor?: TurnRecordPageCursor,
  ): Promise<TurnRecordPage> {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error('TurnRecord page limit must be a positive safe integer');
    }
    this.context.turnRecordStore.assertNoFileMissing([sourceChannelId]);
    const lines = await this.context.turnRecordStore.readTurnRecordsBackwards(
      sourceChannelId,
      limit + 1,
      cursor && placeOfCursor(cursor),
    );
    const isLive = this.isSourceTurnLive(sourceChannelId);
    const page = lines.slice(0, limit).reverse()
      .flatMap(({ record, ...line }) => (record && isLive(record) ? [{ ...line, record }] : []));
    const exhausted = lines.length <= limit;
    return {
      records: await this.resolveStoredTurnRecords(
        page,
        { readOperation: 'readSourceTurnRecordPage', channelId: sourceChannelId, limit },
        { exhausted },
      ),
      exhausted,
      ...(exhausted ? {} : { nextCursor: cursorOfPlace(lines[limit - 1]!.place) }),
    };
  }

  /**
   * The turns of these channels whose work was never handed over, by completion
   * time. The database answers that; only then is the owner's tombstone state
   * read again from the authoritative L0 journal, before a turn is returned.
   * No history is truncated or accepted on partial evidence.
   */
  async *streamRecoverableBackgroundWorkTurnRecords(
    sourceChannelIds: readonly string[],
    options: TurnRecordRecoveryScanOptions = {},
  ): AsyncGenerator<TurnRecord> {
    const uniqueSources = [...new Set(sourceChannelIds)];
    const evidenceBlockedOwners = new Set<string>();
    const retiredEvidenceChecks = new Map<string, boolean>();
    const open = this.context.turnRecordStore.streamTurnRecordsForRecovery(uniqueSources, options.signal);
    for await (const record of open) {
      const logicalSessionId = record.sessionId ?? record.channelId;
      if (evidenceBlockedOwners.has(logicalSessionId)) continue;
      try {
        if (!await this.isRecoveryTurnEligible(
          logicalSessionId,
          record.turnId,
          options,
          retiredEvidenceChecks,
        )) continue;
      } catch (error) {
        if (!isTurnRecordRecoveryEvidenceError(error)) throw error;
        evidenceBlockedOwners.add(logicalSessionId);
        const rawCode = (error as NodeJS.ErrnoException).code;
        const errno = typeof rawCode === 'string' && rawCode ? rawCode : 'UNKNOWN';
        const corruptOwnerEvidence = (
          error as NodeJS.ErrnoException & {
            corruptOwnerEvidence?: CorruptTurnRecordRecoveryEvidenceSkip;
          }
        ).corruptOwnerEvidence;
        if (errno === 'EBADMSG' && !corruptOwnerEvidence) throw error;
        const skip = corruptOwnerEvidence ?? { errno, ownerSessionId: logicalSessionId };
        log.warn(
          `Skipping background-work handoff recovery owner ${logicalSessionId} (${errno})`,
          { errno, ownerSessionId: logicalSessionId },
        );
        options.onEvidenceOwnerSkipped?.(skip);
        continue;
      }
      yield record;
    }
  }
}

/** The chat entries that a turn's messages were kept as. */
function messageEntryIds({ userMessage, assistantMessage }: TurnRecord): number[] {
  return [userMessage.sessionEntryId, assistantMessage?.sessionEntryId].filter(id => id !== undefined);
}

/** A stored turn with the texts of the full record, or those that are known without it; others are empty. */
function withTexts(
  { record, userText, assistantText }: StoredTurnRecord,
  live: SessionEntryRangeResolver,
  full?: TurnRecord,
): TurnRecord {
  const textOf = (text: TurnRecordText, id = 0): string => (
    text === true ? live(turnRecordChatChannelId(record), id, id)[0]?.content.trim() ?? '' : text ?? ''
  );
  const { userMessage, assistantMessage } = record;
  return {
    ...record,
    userMessage: full?.userMessage
      ?? { ...userMessage, content: textOf(userText, userMessage.sessionEntryId) },
    ...(assistantMessage ? {
      assistantMessage: full?.assistantMessage
        ?? { ...assistantMessage, content: textOf(assistantText, assistantMessage.sessionEntryId) },
    } : {}),
  };
}

function requireSourceTurn(
  sourceChannelId: string,
  turnId: string,
): { readonly channelId: string; readonly turnId: string } {
  const source = { channelId: sourceChannelId.trim(), turnId: turnId.trim() };
  if (!source.channelId || !source.turnId) {
    throw new Error('Source TurnRecord lookup requires a physical channel and turn id');
  }
  return source;
}

function cursorOfPlace({ segment, offset }: TurnRecordPlace): TurnRecordPageCursor {
  return `${String(segment)}:${String(offset)}` as TurnRecordPageCursor;
}

function placeOfCursor(cursor: TurnRecordPageCursor): Pick<TurnRecordPlace, 'segment' | 'offset'> {
  const [segment, offset] = cursor.split(':').map(Number);
  if (!Number.isSafeInteger(segment) || !Number.isSafeInteger(offset)) {
    throw new Error('TurnRecord page cursor is not one of this store');
  }
  return { segment: segment!, offset: offset! };
}

export {
  TurnRecordEligibilitySnapshotChangedError,
  TurnRecordEligibilitySnapshotInvalidError,
};
export type { SourceTurnRecordEligibility };
