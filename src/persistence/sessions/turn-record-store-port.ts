import type {
  ToolCallOutcome,
  TurnID,
  TurnRecord,
} from '../../shared/contracts/runtime.js';
import type {
  TurnRecordRecoveryEvidenceSkip,
} from '../../core/agent/background-work/recovery-contract.js';

/**
 * Content-free projection used by deterministic usage aggregation.
 *
 * Keeping this projection at the persistence boundary prevents callers that
 * only need timestamps and tool outcomes from retaining or redaction-resolving
 * the much larger observability/session payload of historical TurnRecords.
 */
export interface TurnRecordUsageToolCall {
  readonly toolName: string;
  readonly outcome?: ToolCallOutcome;
  readonly isError?: boolean;
}

export interface TurnRecordUsageRecord {
  readonly turnId: TurnID;
  readonly startedAt: number;
  readonly toolCalls: readonly TurnRecordUsageToolCall[];
}

/** Opaque continuation of a page. Turns recorded after the first page never show up in a later one. */
export type TurnRecordPageCursor = string & {
  readonly __turnRecordPageCursor: unique symbol;
};

export interface TurnRecordPage {
  /** Recorded turns in ascending (oldest-first) order within this page. */
  readonly records: TurnRecord[];
  /** Present only while older turns remain. */
  readonly nextCursor?: TurnRecordPageCursor;
  /** True only when nothing older than this page is on record. */
  readonly exhausted: boolean;
}

/**
 * One answer for an exact physical-channel + TurnID lookup.
 *
 * Callers must not reconstruct this result with separate count/find operations:
 * doing so admits a mutation between the two observations. `duplicated` is a
 * first-class fail-closed state rather than an arbitrary selected record.
 */
export type TurnRecordIdentityLookup<T = TurnRecord> =
  | { readonly kind: 'missing' }
  | { readonly kind: 'duplicated' }
  | { readonly kind: 'unique'; readonly record: T };

/** The line of a record file that holds one turn. Newer lines have the higher segment, then offset. */
export interface TurnRecordPlace {
  readonly segment: number;
  readonly offset: number;
  readonly bytes: number;
}

/**
 * A message's text as the table keeps it: its own copy, `true` where the chat
 * holds exactly the same, null where neither may answer and the file has to.
 */
export type TurnRecordText = string | true | null;

/** One turn as it comes back out of the database. */
export interface StoredTurnRecord {
  readonly place: TurnRecordPlace;
  /** Texts are empty and the captured prompt is missing: never a record to write or to validate. */
  readonly record: TurnRecord;
  readonly userText: TurnRecordText;
  readonly assistantText: TurnRecordText;
}

/** A line read back: `record` is null when it is damaged. */
export type StoredTurnRecordLine = Omit<StoredTurnRecord, 'record'> & {
  readonly turnId: string | null;
  readonly record: TurnRecord | null;
};

/** What the chat holds now of the messages a record is about. */
export interface TurnRecordChat {
  /** Null for a session that keeps no chat. */
  readonly channelId: string | null;
  readonly texts: ReadonlyMap<number, string>;
}

/** What reading the tombstone authority for a recovery cost. */
export interface TurnRecordRecoveryScanStats {
  authorityActionsReturned?: number;
  authorityBytesRead?: number;
  authorityFilesScanned?: number;
  authorityMainMessageBytesRetained?: number;
  authorityOwnersScanned?: number;
  authorityPeakOpenFilesOffPrimary?: number;
  authorityPeakCachedOwners?: number;
  authorityPeakCachedTombstones?: number;
  authorityPeakResultBytes?: number;
  authorityPeakRowBytesOffPrimary?: number;
  authorityRowsScanned?: number;
}

export interface TurnRecordRecoveryScanOptions {
  onEvidenceOwnerSkipped?: (skip: TurnRecordRecoveryEvidenceSkip) => void;
  signal?: AbortSignal;
  stats?: TurnRecordRecoveryScanStats;
}

/**
 * Recorded turns: written to their file, read from the database. Every answer
 * is about all that the files hold. Where the database lacks something, the
 * answer waits until it has been read into it.
 */
export interface TurnRecordStorePort {
  /**
   * Writes the record to its file and then its row. Only the file has to
   * succeed: a row that is missing is found and added by the next question.
   * `readChat` tells what the chat holds of the turn's messages right now.
   */
  appendTurnRecord(record: TurnRecord, readChat: () => TurnRecordChat): Promise<void>;
  /**
   * Waits until these channels have been read into the database once. Call it
   * before taking fences: the first reading of a long history takes a while.
   */
  awaitCovered(channelIds: readonly string[], signal?: AbortSignal): Promise<void>;
  /** The logical session that each turn's one record names, by channel and TurnID as given. */
  lookupTurnRecordOwners(
    turnIdsByChannel: ReadonlyMap<string, readonly string[]>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, TurnRecordIdentityLookup<string>>>>;
  lookupTurnRecord(
    channelId: string,
    turnId: string,
    signal?: AbortSignal,
  ): Promise<TurnRecordIdentityLookup<StoredTurnRecord>>;
  /** Refuses channels with a file missing between others: what it held would be left out unnoticed. */
  assertNoFileMissing(channelIds: readonly string[]): void;
  /** At most `limit` lines, newest first, beginning before `before`. */
  readTurnRecordsBackwards(
    channelId: string,
    limit: number,
    before?: Pick<TurnRecordPlace, 'segment' | 'offset'>,
  ): Promise<readonly StoredTurnRecordLine[]>;
  /**
   * Turns whose work was never handed over, by completion time. Each handoff
   * has been checked against the complete record; the record returned with it
   * carries no texts.
   */
  streamTurnRecordsForRecovery(
    channelIds: readonly string[],
    signal?: AbortSignal,
  ): AsyncIterable<TurnRecord>;
  /** The record as it was captured, prompt and all. This one is read from its file. */
  readFullTurnRecord(channelId: string, stored: StoredTurnRecord): Promise<TurnRecord>;
}
