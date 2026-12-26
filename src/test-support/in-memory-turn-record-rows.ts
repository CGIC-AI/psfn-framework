import type { TurnRecord } from '../shared/contracts/runtime.js';
import { SessionStore } from '../persistence/sessions/store.js';
import type { SessionStoreOptions } from '../persistence/sessions/store-primitives.js';
import type { TurnRecordReading } from '../persistence/sessions/turn-record-catch-up.js';
import { readTurnRecordFiles } from '../persistence/sessions/turn-record-files.js';
import {
  settleTurnRecordTexts,
  type OpenTurnRecordHandoff,
  type TurnRecordAnswer,
  type TurnRecordClaim,
  type TurnRecordCoverage,
  type TurnRecordCoverageStep,
  type TurnRecordRow,
  type TurnRecordRows,
  type TurnRecordSource,
} from '../persistence/sessions/turn-record-rows.js';
import type {
  StoredTurnRecordLine,
  TurnRecordChat,
  TurnRecordPlace,
  TurnRecordStorePort,
} from '../persistence/sessions/turn-record-store-port.js';
import { createTurnRecordStore, type TurnRecordStoreOptions } from '../persistence/sessions/turn-record-store.js';

interface Line extends TurnRecordRow {
  readonly channelId: string;
  readonly segment: number;
}

function comparePlaces(
  left: Pick<TurnRecordPlace, 'segment' | 'offset'>,
  right: Pick<TurnRecordPlace, 'segment' | 'offset'>,
): number {
  return left.segment - right.segment || left.offset - right.offset;
}

function compareHandoffs(
  left: Pick<OpenTurnRecordHandoff, 'completedAt' | 'turnId' | 'channelId'>,
  right: Pick<OpenTurnRecordHandoff, 'completedAt' | 'turnId' | 'channelId'>,
): number {
  return left.completedAt - right.completedAt
    || (left.turnId < right.turnId ? -1 : left.turnId > right.turnId ? 1 : 0)
    || (left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0);
}

/**
 * The tables' behaviour for tests without a database. It knows no chat, so the
 * texts of what it reads from a file are asked from the file again.
 */
export class InMemoryTurnRecordRows implements TurnRecordRows {
  private readonly files = new Map<string, Map<number, TurnRecordCoverage>>();
  private lines: Line[] = [];

  constructor(
    private readonly isHandedOver: (sessionId: string, turnId: string, fingerprint: string) => boolean = () => false,
  ) {}

  private answer<T>(channelIds: readonly string[], rows: readonly T[] = []): Promise<TurnRecordAnswer<T>> {
    return Promise.resolve({
      covered: channelIds.flatMap(channelId => (
        [...this.files.get(channelId)?.values() ?? []].map(file => ({ ...file, channelId }))
      )),
      rows,
    });
  }

  private move({ channelId, segment, from, to }: TurnRecordCoverageStep): boolean {
    const files = this.files.get(channelId) ?? new Map<number, TurnRecordCoverage>();
    const known = files.get(segment);
    const isThere = from
      ? known?.inode === from.inode && known.coveredBytes === from.coveredBytes
        && known.lineStart === from.lineStart && known.modifiedNs === from.modifiedNs
      : !known;
    if (!isThere) return false;
    if (to) files.set(segment, to);
    else files.delete(segment);
    this.files.set(channelId, files);
    return true;
  }

  private add({ channelId, segment, rows }: TurnRecordCoverageStep): void {
    this.lines.push(...rows.map(row => ({ ...row, channelId, segment })));
    this.lines.sort(comparePlaces);
  }

  coverage(channelIds: readonly string[]): Promise<TurnRecordAnswer<never>> {
    return this.answer(channelIds);
  }

  coveredChannelIds(): Promise<string[]> {
    return Promise.resolve([...this.files].filter(([, files]) => files.size > 0).map(([channelId]) => channelId));
  }

  append(step: TurnRecordCoverageStep): Promise<boolean> {
    const moved = this.move(step);
    if (moved) this.add(step);
    const known = this.files.get(step.channelId)?.get(step.segment);
    if (!moved && known && known.coveredBytes === step.from?.coveredBytes && known.lineStart === known.coveredBytes) {
      this.files.get(step.channelId)!.set(step.segment, { ...known, tail: '' });
    }
    return Promise.resolve(moved);
  }

  forgetTexts(channelId: string, place: Pick<TurnRecordPlace, 'segment' | 'offset'>): Promise<void> {
    this.lines = this.lines.map(line => (
      line.channelId === channelId && comparePlaces(line, place) === 0
        ? { ...line, userText: null, assistantText: null }
        : line
    ));
    return Promise.resolve();
  }

  takeOver(step: TurnRecordCoverageStep): Promise<boolean> {
    if (!this.move(step)) return Promise.resolve(false);
    const { channelId, segment, replaceFrom } = step;
    if (replaceFrom !== undefined) {
      this.lines = this.lines.filter(line => (
        line.channelId !== channelId || line.segment !== segment || line.offset < replaceFrom
      ));
    }
    this.add({ ...step, rows: step.rows.map(row => settleTurnRecordTexts(row, new Map())) });
    return Promise.resolve(true);
  }

  claims(
    channelIds: readonly string[],
    turns: readonly TurnRecordSource[],
  ): Promise<TurnRecordAnswer<TurnRecordClaim>> {
    const claims = new Map<string, TurnRecordClaim>();
    for (const { channelId, turnId, record, logicalSessionId } of this.lines) {
      if (!channelIds.includes(channelId)) continue;
      if (turnId !== null && !turns.some(turn => turn.channelId === channelId && turn.turnId === turnId)) continue;
      const key = JSON.stringify([channelId, turnId]);
      const claim = claims.get(key);
      claims.set(key, {
        channelId,
        turnId,
        lines: (claim?.lines ?? 0) + 1,
        readable: (claim?.readable ?? 0) + (record === null ? 0 : 1),
        logicalSessionId: claim?.logicalSessionId ?? logicalSessionId,
      });
    }
    return this.answer(channelIds, [...claims.values()]);
  }

  private stored(lines: readonly Line[]): StoredTurnRecordLine[] {
    return lines.map(({ segment, offset, bytes, turnId, record, userText, assistantText }) => ({
      place: { segment, offset, bytes },
      turnId,
      record: record === null ? null : JSON.parse(record) as TurnRecord,
      userText,
      assistantText,
    }));
  }

  linesOfTurn(channelId: string, turnId: string): Promise<TurnRecordAnswer<StoredTurnRecordLine>> {
    return this.answer([channelId], this.stored(this.lines.filter(line => (
      line.channelId === channelId && (line.turnId === turnId || line.turnId === null)
    )).slice(0, 2)));
  }

  linesBackwards(
    channelId: string,
    limit: number,
    before?: Pick<TurnRecordPlace, 'segment' | 'offset'>,
  ): Promise<TurnRecordAnswer<StoredTurnRecordLine>> {
    return this.answer([channelId], this.stored(this.lines.filter(line => (
      line.channelId === channelId && (!before || comparePlaces(line, before) < 0)
    )).reverse().slice(0, limit)));
  }

  openHandoffs(
    channelIds: readonly string[],
    limit: number,
    after?: TurnRecordSource & Pick<OpenTurnRecordHandoff, 'completedAt'>,
  ): Promise<TurnRecordAnswer<OpenTurnRecordHandoff>> {
    const open = this.lines.flatMap((line): OpenTurnRecordHandoff[] => {
      const { channelId, turnId, record, completedAt, logicalSessionId } = line;
      if (!line.handoffFingerprint || !turnId || record === null || !channelIds.includes(channelId)) return [];
      const isRecordedTwice = this.lines.some(other => (
        other !== line && other.channelId === channelId && other.turnId === turnId
        && other.record !== null && other.handoffFingerprint !== ''
      ));
      const wasHandedOver = [line.handoffFingerprint, line.handoffOriginalFingerprint]
        .some(fingerprint => fingerprint && this.isHandedOver(logicalSessionId!, turnId, fingerprint));
      return isRecordedTwice || wasHandedOver ? [] : [{
        channelId,
        turnId,
        completedAt: completedAt!,
        record: JSON.parse(record) as TurnRecord,
        repairedHandoff: line.repairedHandoff === null
          ? null
          : JSON.parse(line.repairedHandoff) as OpenTurnRecordHandoff['repairedHandoff'],
        originalFingerprint: line.handoffOriginalFingerprint,
      }];
    });
    return this.answer(channelIds, open
      .sort(compareHandoffs)
      .filter(handoff => !after || compareHandoffs(handoff, after) > 0)
      .slice(0, limit));
  }
}

/** Reads the record files in the process that asks. */
export function readTurnRecordsHere(sessionsDir: string): TurnRecordReading {
  return {
    async *read(channelId, covered) {
      yield* readTurnRecordFiles(sessionsDir, channelId, covered);
    },
    close: () => undefined,
  };
}

/** A record store that needs neither a database nor a second process. */
export function createInMemoryTurnRecordStore(
  sessionsDir: string,
  options: TurnRecordStoreOptions = {},
): TurnRecordStorePort {
  return createTurnRecordStore(sessionsDir, {
    rows: new InMemoryTurnRecordRows(),
    reading: readTurnRecordsHere(sessionsDir),
    ...options,
  });
}

/** A session store that can read its turns back although the test has no database. */
export function openSessionStore(sessionsDir: string, options: SessionStoreOptions = {}): SessionStore {
  return new SessionStore(sessionsDir, {
    turnRecordStore: createInMemoryTurnRecordStore(sessionsDir),
    ...options,
  });
}

/** What a session that keeps no chat holds of a turn. */
export const withoutChat = (): TurnRecordChat => ({ channelId: null, texts: new Map() });

/** The latest records of a channel as they were captured, oldest first. */
export async function readCapturedTurnRecords(
  store: Pick<TurnRecordStorePort, 'readTurnRecordsBackwards' | 'readFullTurnRecord'>,
  channelId: string,
  limit: number,
): Promise<TurnRecord[]> {
  const lines = await store.readTurnRecordsBackwards(channelId, limit);
  return Promise.all(lines.flatMap(({ record, ...line }) => (
    record ? [store.readFullTurnRecord(channelId, { ...line, record })] : []
  )).reverse());
}
