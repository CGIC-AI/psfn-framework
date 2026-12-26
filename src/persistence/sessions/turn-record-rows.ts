import {
  fingerprintBackgroundWorkHandoff,
  parseTurnRecordBackgroundWorkHandoffRecovery,
} from '../../core/agent/background-work/types.js';
import { parseTurnId } from '../../core/turns/id.js';
import type {
  TurnRecord,
  TurnRecordBackgroundWorkHandoff,
} from '../../shared/contracts/runtime.js';
import { resolveToolCallOutcome } from '../../shared/contracts/tool-call-outcome.js';
import { isRecord } from '../../shared/utils/types.js';
import { restoreSnapshotSection } from './turn-record-snapshot-view.js';
import type { StoredTurnRecordLine, TurnRecordPlace, TurnRecordText } from './turn-record-store-port.js';
import { normalizeTurnRecord, parseTurnIdOrBackfill } from './turn-records.js';

/** One line of a record file as the database keeps it. */
export interface TurnRecordRow extends Pick<TurnRecordPlace, 'offset' | 'bytes'> {
  /** Null for a damaged line that does not say whose it is: any turn could be the one. */
  readonly turnId: string | null;
  /** The record as JSON, without texts and captured prompt; null for a damaged line. */
  readonly record: string | null;
  readonly logicalSessionId: string | null;
  readonly completedAt: number | null;
  readonly chatChannelId: string | null;
  readonly userEntryId: number | null;
  readonly assistantEntryId: number | null;
  readonly userText: TurnRecordText;
  readonly assistantText: TurnRecordText;
  /** What the handoff ledger knows the work by; '' when the handoff cannot be used, null without one. */
  readonly handoffFingerprint: string | null;
  readonly handoffOriginalFingerprint: string | null;
  /** The handoff as JSON where jobs of a retired form had to be left out. */
  readonly repairedHandoff: string | null;
}

/** How much of one record file the database holds. */
export interface TurnRecordCoverage {
  readonly segment: number;
  readonly inode: string;
  readonly coveredBytes: number;
  /** Where reading goes on: the start of an unfinished last line, otherwise the end. */
  readonly lineStart: number;
  readonly modifiedNs: string;
  /**
   * Length and hash of the last bytes before `lineStart`: shows that a longer
   * file only grew. Empty when it is known that it was changed as well.
   */
  readonly tail: string;
}

/** Moves the coverage of one file on, together with the rows of the lines in between. */
export interface TurnRecordCoverageStep {
  readonly channelId: string;
  readonly segment: number;
  /** What the database has to hold for the step to count; null: nothing about this file. */
  readonly from: Omit<TurnRecordCoverage, 'tail'> | null;
  /** Null when the file is gone. */
  readonly to: TurnRecordCoverage | null;
  /** Rows from this offset on are outdated. */
  readonly replaceFrom?: number;
  readonly rows: readonly TurnRecordRow[];
}

/** One recorded turn, by the channel it came in on. */
export interface TurnRecordSource {
  readonly channelId: string;
  readonly turnId: string;
}

/** What a channel's lines that name one turn say, or those that name none (`turnId` null). */
export interface TurnRecordClaim {
  readonly channelId: string;
  readonly turnId: string | null;
  readonly lines: number;
  /** How many of them are not damaged. */
  readonly readable: number;
  readonly logicalSessionId: string | null;
}

/** Work a turn handed over that the ledger has never seen. */
export interface OpenTurnRecordHandoff extends TurnRecordSource {
  readonly completedAt: number;
  readonly record: TurnRecord;
  readonly repairedHandoff: TurnRecordBackgroundWorkHandoff | null;
  readonly originalFingerprint: string | null;
}

/**
 * An answer and what the database held of the asked channels' files when it
 * gave it, both from one statement: only the two together say whether the
 * answer is about everything that was recorded.
 */
export interface TurnRecordAnswer<T> {
  readonly covered: readonly (TurnRecordCoverage & { readonly channelId: string })[];
  readonly rows: readonly T[];
}

/** The copy of the record files in the companion's database. */
export interface TurnRecordRows {
  coverage(channelIds: readonly string[]): Promise<TurnRecordAnswer<never>>;
  /** Every channel the database holds something of, whether or not its files are still there. */
  coveredChannelIds(): Promise<string[]>;
  /**
   * Adds the row of a line that was just written, its texts settled. False,
   * and nothing written, when the database was not at that point of the file.
   */
  append(step: TurnRecordCoverageStep): Promise<boolean>;
  /** Takes the texts of one line out again. */
  forgetTexts(channelId: string, place: Pick<TurnRecordPlace, 'segment' | 'offset'>): Promise<void>;
  /** Takes over what was read from a file, settling the texts by the chat. False as for `append`. */
  takeOver(step: TurnRecordCoverageStep): Promise<boolean>;
  /** What is on record of these turns, and which lines of the channels do not say whose they are. */
  claims(
    channelIds: readonly string[],
    turns: readonly TurnRecordSource[],
  ): Promise<TurnRecordAnswer<TurnRecordClaim>>;
  /** The lines that name this turn or none, two at most: a second one settles the answer. */
  linesOfTurn(channelId: string, turnId: string): Promise<TurnRecordAnswer<StoredTurnRecordLine>>;
  /** Newest first, beginning before `before`. */
  linesBackwards(
    channelId: string,
    limit: number,
    before?: Pick<TurnRecordPlace, 'segment' | 'offset'>,
  ): Promise<TurnRecordAnswer<StoredTurnRecordLine>>;
  /** Oldest first, beginning after `after`. */
  openHandoffs(
    channelIds: readonly string[],
    limit: number,
    after?: TurnRecordSource & Pick<OpenTurnRecordHandoff, 'completedAt'>,
  ): Promise<TurnRecordAnswer<OpenTurnRecordHandoff>>;
}

/** The channel whose chat holds a record's two messages. */
export function turnRecordChatChannelId(record: TurnRecord): string {
  const channelId = record.observability?.snapshot?.sessionContext?.channelId;
  return typeof channelId === 'string' && channelId ? channelId : record.channelId;
}

/** Everything normal operation reads of a record. Texts, prompt and tool results stay in the file. */
function withoutTextsAndCapture(record: TurnRecord): TurnRecord {
  const { observability, assistantMessage, ...rest } = record;
  const sessionContext = observability?.snapshot?.sessionContext;
  return {
    ...rest,
    userMessage: { ...record.userMessage, content: '' },
    ...(assistantMessage ? { assistantMessage: { ...assistantMessage, content: '' } } : {}),
    toolCalls: record.toolCalls.map((toolCall) => {
      const { toolName, toolCallId, isError, provenanceRefs } = toolCall;
      // Old records say it only through the result, which stays in the file.
      const outcome = resolveToolCallOutcome(toolCall);
      return {
        toolName,
        ...(toolCallId ? { toolCallId } : {}),
        ...(outcome ? { outcome } : {}),
        ...(isError === undefined ? {} : { isError }),
        ...(provenanceRefs ? { provenanceRefs } : {}),
      };
    }),
    ...(sessionContext ? {
      observability: {
        stages: [],
        retrievals: [],
        snapshot: restoreSnapshotSection({
          sessionContext: {
            channelId: sessionContext.channelId,
            autoCompactionEligible: sessionContext.autoCompactionEligible,
          },
        }),
      },
    } : {}),
  };
}

function handedOverWork(
  record: TurnRecord,
): Pick<TurnRecordRow, 'handoffFingerprint' | 'handoffOriginalFingerprint' | 'repairedHandoff'> {
  const none = { handoffFingerprint: null, handoffOriginalFingerprint: null, repairedHandoff: null };
  if (record.status !== 'completed' || !record.backgroundWorkHandoff) return none;
  try {
    const { jobs, originalManifestFingerprint } = parseTurnRecordBackgroundWorkHandoffRecovery(record);
    if (jobs.length === 0) return none;
    return {
      handoffFingerprint: fingerprintBackgroundWorkHandoff(jobs),
      handoffOriginalFingerprint: originalManifestFingerprint ?? null,
      repairedHandoff: originalManifestFingerprint
        ? JSON.stringify({ schemaVersion: 1, jobs: [...jobs] } satisfies TurnRecordBackgroundWorkHandoff)
        : null,
    };
  } catch {
    // The turn stays readable; only its work can never be handed over again.
    return { ...none, handoffFingerprint: '' };
  }
}

function entryId(value: number | undefined): number | null {
  return Number.isSafeInteger(value) && value! > 0 ? value! : null;
}

/** Whether PostgreSQL gives a text back as it was; it takes no NUL and no half of a surrogate pair. */
function isStorableText(value: string): boolean {
  return value.isWellFormed() && !value.includes('\u0000');
}

/** The row of a normalized record. Its texts are still the record's own: see {@link settleTurnRecordTexts}. */
export function turnRecordRow(
  record: TurnRecord,
  place: Pick<TurnRecordPlace, 'offset' | 'bytes'>,
): TurnRecordRow {
  const logicalSessionId = record.sessionId ?? record.channelId;
  if (!isStorableText(logicalSessionId)) return damagedTurnRecordRow(place, record.turnId);
  const chatChannelId = turnRecordChatChannelId(record);
  return {
    offset: place.offset,
    bytes: place.bytes,
    turnId: record.turnId,
    record: JSON.stringify(withoutTextsAndCapture(record)),
    logicalSessionId,
    completedAt: record.completedAt,
    chatChannelId: isStorableText(chatChannelId) ? chatChannelId : null,
    userEntryId: entryId(record.userMessage.sessionEntryId),
    assistantEntryId: entryId(record.assistantMessage?.sessionEntryId),
    userText: record.userMessage.content,
    assistantText: record.assistantMessage?.content ?? null,
    ...handedOverWork(record),
  };
}

function damagedTurnRecordRow(
  place: Pick<TurnRecordPlace, 'offset' | 'bytes'>,
  turnId: string | null,
): TurnRecordRow {
  return {
    offset: place.offset,
    bytes: place.bytes,
    turnId,
    record: null,
    logicalSessionId: null,
    completedAt: null,
    chatChannelId: null,
    userEntryId: null,
    assistantEntryId: null,
    userText: null,
    assistantText: null,
    handoffFingerprint: null,
    handoffOriginalFingerprint: null,
    repairedHandoff: null,
  };
}

/** How every record begins that this code writes. */
const RECORD_BEGINNING = '{"schemaVersion":1,"turnId":"';

/**
 * The rows of a line as it lies in the file. A line that cannot be read still
 * gets one: it is evidence that a turn may have been recorded there, and the
 * reading must not stop at it.
 */
export function turnRecordRowsOfLine(
  line: Buffer,
  channelId: string,
  place: Pick<TurnRecordPlace, 'offset' | 'bytes'>,
): TurnRecordRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8')) as unknown;
  } catch {
    const next = line.indexOf(RECORD_BEGINNING, 1);
    if (next === -1) return [damagedTurnRecordRow(place, turnIdBeforeTheCut(line, channelId))];
    // Behind a record that was only half written stands the next one, on the
    // same line but whole.
    const half = turnIdBeforeTheCut(line.subarray(0, next), channelId);
    const rest = turnRecordRowsOfLine(
      line.subarray(next),
      channelId,
      { offset: place.offset + next, bytes: place.bytes - next },
    );
    return half === null
      ? rest
      : [damagedTurnRecordRow({ offset: place.offset, bytes: next }, half), ...rest];
  }
  try {
    const row = turnRecordRow(normalizeTurnRecord(parsed, channelId), place);
    // A record from before messages had ids may be about any of the chat, also
    // about one that was taken out of it. Its texts stay in the file.
    return [row.userEntryId === null && row.assistantEntryId === null
      ? { ...row, userText: null, assistantText: null }
      : row];
  } catch {
    return [damagedTurnRecordRow(place, claimedTurnId(parsed, channelId))];
  }
}

/** The fields that stand whole in a line that breaks off somewhere still say whose it is. */
function turnIdBeforeTheCut(cut: Buffer, channelId: string): string | null {
  const line = cut.toString('utf8');
  let fields: unknown = null;
  const areWholeUntil = (end: number): boolean => {
    try {
      fields = JSON.parse(`${line.slice(0, end)}}`) as unknown;
      return true;
    } catch {
      return false;
    }
  };
  let depth = 0;
  let isInString = false;
  let isCut = false;
  for (let at = 0; at < line.length && !isCut; at += 1) {
    const character = line[at]!;
    if (isInString) {
      if (character === '\\') at += 1;
      else if (character === '"') isInString = false;
    } else if (character === '"') isInString = true;
    else if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') depth -= 1;
    else if (character === ',' && depth === 1) isCut = !areWholeUntil(at);
  }
  // A text ends with its quote; a number might have gone on.
  if (!isCut && line.endsWith('"')) areWholeUntil(line.length);
  return claimedTurnId(fields, channelId);
}

function claimedTurnId(parsed: unknown, channelId: string): string | null {
  if (!isRecord(parsed)) return null;
  try {
    return parseTurnIdOrBackfill(parsed, channelId);
  } catch {
    return null;
  }
}

/**
 * Decides what of the texts goes into the table. A text of a turn that has a
 * message in the chat may only be kept as long as that message is there:
 * taking the message out is what takes the text out of the table again.
 */
export function settleTurnRecordTexts(
  row: TurnRecordRow,
  chat: ReadonlyMap<number, string>,
): TurnRecordRow {
  const settle = (text: TurnRecordText, own: number | null, other: number | null): TurnRecordText => {
    const message = own ?? other;
    if (message === null) return text;
    if (!chat.has(message)) return null;
    return own !== null && chat.get(own)!.trim() === text ? true : text;
  };
  return {
    ...row,
    userText: settle(row.userText, row.userEntryId, row.assistantEntryId),
    assistantText: settle(row.assistantText, row.assistantEntryId, row.userEntryId),
  };
}

/** Same turn id form as the rows have; throws for anything that is no turn id. */
export function canonicalTurnId(turnId: string): string {
  const parsed = parseTurnId(turnId, 'turnId');
  if (!parsed) throw new Error('TurnRecord identity lookup requires a TurnID');
  return parsed;
}
