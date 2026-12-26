import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeChannelId } from './store-file-contracts.js';
import {
  turnRecordRowsOfLine,
  type TurnRecordCoverage,
  type TurnRecordCoverageStep,
  type TurnRecordRow,
} from './turn-record-rows.js';
import type { TurnRecordPlace } from './turn-record-store-port.js';
import {
  TURN_RECORD_SEGMENT_MAX_BYTES,
  turnRecordFileState,
  turnRecordsDir,
  type AppendedTurnRecordLine,
  type TurnRecordFileState,
} from './turn-records.js';

/** One record file as it lies on disk. The one still written to has the highest segment. */
export interface TurnRecordFile extends TurnRecordFileState {
  readonly segment: number;
  readonly path: string;
}

const NEWLINE_BYTE = 0x0a;
/** How often a listing starts over because a rotation renamed a file under it. */
const LISTING_ATTEMPTS = 5;
const READ_CHUNK_BYTES = 1024 * 1024;
/** A step is written and answered as a whole, so it stays small enough not to be felt. */
const STEP_BYTES = 1024 * 1024;
const STEP_ROWS = 200;
/** A record is far shorter than a segment. Of a longer line only the beginning is kept in memory. */
const LINE_MAX_BYTES = 2 * TURN_RECORD_SEGMENT_MAX_BYTES;
const LINE_BEGINNING_BYTES = 128;
const TAIL_BYTES = 4096;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The record files of each channel, oldest first. Asks the directory and the
 * file sizes only: this runs before every answer, and opens nothing.
 */
export function listTurnRecordFiles(
  sessionsDir: string,
  channelIds: readonly string[],
): ReadonlyMap<string, readonly TurnRecordFile[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return listOnce(turnRecordsDir(sessionsDir), channelIds);
    } catch (error) {
      if (!isMissing(error) || attempt === LISTING_ATTEMPTS) throw error;
    }
  }
}

function listOnce(
  directory: string,
  channelIds: readonly string[],
): ReadonlyMap<string, readonly TurnRecordFile[]> {
  const names = new Set<string>();
  const sealed = new Map<string, { segment: number; path: string }[]>();
  for (const name of namesIn(directory)) {
    names.add(name);
    const [, stem, segment] = /^(.+)\.(\d{5,})\.jsonl$/u.exec(name) ?? [];
    if (!stem || !segment) continue;
    const files = sealed.get(stem) ?? [];
    files.push({ segment: Number(segment), path: join(directory, name) });
    sealed.set(stem, files);
  }
  return new Map(channelIds.map((channelId) => {
    const stem = sanitizeChannelId(channelId);
    const files = (sealed.get(stem) ?? [])
      .sort((left, right) => left.segment - right.segment)
      .map(({ segment, path }) => ({ segment, path, ...turnRecordFileState(path) }));
    if (names.has(`${stem}.jsonl`)) {
      const path = join(directory, `${stem}.jsonl`);
      // The number the file gets when it is full, so its rows keep their place then.
      const active = { segment: (files.at(-1)?.segment ?? 0) + 1, path, ...turnRecordFileState(path) };
      // A rotation that stopped halfway leaves one file under both names.
      if (!files.some(file => file.inode === active.inode)) files.push(active);
    }
    return [channelId, files.filter(file => file.bytes > 0)];
  }));
}

function namesIn(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Whether the database holds all of these files as they are now, and nothing else. */
export function coversTurnRecordFiles(
  covered: readonly TurnRecordCoverage[],
  files: readonly TurnRecordFile[],
): boolean {
  return covered.length === files.length && files.every((file) => {
    const known = covered.find(({ segment }) => segment === file.segment);
    return known !== undefined && coversFile(known, file);
  });
}

function coversFile(known: TurnRecordCoverage, file: TurnRecordFile): boolean {
  return known.inode === file.inode
    && known.coveredBytes === file.bytes
    && known.modifiedNs === file.modifiedNs;
}

/** Length and hash of the end of `bytes`. */
function tailOf(bytes: Buffer): string {
  const tail = bytes.subarray(-TAIL_BYTES);
  return `${String(tail.length)}:${createHash('sha256').update(tail).digest('hex')}`;
}

/**
 * How a line that was just appended moves the coverage of its file on. Null
 * when the file grew by more than that, because somebody else wrote to it or a
 * line that was cut off had to be ended: then it has to be read.
 */
export function coverageOfAppendedLine(
  { segment, line, before, after }: AppendedTurnRecordLine,
): Pick<TurnRecordCoverageStep, 'from' | 'to'> | null {
  const grew = after.bytes === (before?.bytes ?? 0) + line.length;
  if (!grew || (before && before.inode !== after.inode)) return null;
  const covered = ({ inode, bytes, modifiedNs }: TurnRecordFileState): Omit<TurnRecordCoverage, 'tail'> => (
    { segment, inode, coveredBytes: bytes, lineStart: bytes, modifiedNs }
  );
  return { from: before && covered(before), to: { ...covered(after), tail: tailOf(line) } };
}

/**
 * Compares a channel's files with what the database holds of them and reads
 * what it lacks: the end of a file that grew, all of a file that is new, was
 * replaced, became shorter or changed inside. Each step stands on the one
 * before it, so whoever stops halfway goes on from there later.
 */
export function* readTurnRecordFiles(
  sessionsDir: string,
  channelId: string,
  covered: readonly TurnRecordCoverage[],
): Generator<TurnRecordCoverageStep> {
  const files = listTurnRecordFiles(sessionsDir, [channelId]).get(channelId)!;
  for (const known of covered) {
    if (files.some(file => file.segment === known.segment)) continue;
    yield { channelId, segment: known.segment, from: known, to: null, replaceFrom: 0, rows: [] };
  }
  for (const file of files) {
    const known = covered.find(({ segment }) => segment === file.segment) ?? null;
    if (!known || !coversFile(known, file)) yield* readFile(channelId, file, known);
  }
}

function* readFile(
  channelId: string,
  file: TurnRecordFile,
  known: TurnRecordCoverage | null,
): Generator<TurnRecordCoverageStep> {
  let descriptor: number;
  try {
    descriptor = openSync(file.path, 'r');
  } catch (error) {
    if (isMissing(error)) return; // Renamed since the listing; the next look finds it.
    throw error;
  }
  try {
    const { ino, size, mtimeNs } = fstatSync(descriptor, { bigint: true });
    if (String(ino) !== file.inode) return;
    const onlyGrew = known !== null
      && known.inode === file.inode
      && known.coveredBytes < Number(size)
      && known.tail !== ''
      && known.tail === tailBefore(descriptor, known.lineStart, Number.parseInt(known.tail, 10));
    const start = onlyGrew ? known.lineStart : 0;
    let from = known;
    // Unless this goes on right behind the rows that are there.
    let replaceFrom = known?.coveredBytes === start ? undefined : start;
    let end = start;
    let lineStart = start;
    let rows: TurnRecordRow[] = [];
    let bytes = 0;
    const step = (): TurnRecordCoverageStep => {
      const to: TurnRecordCoverage = {
        segment: file.segment,
        inode: file.inode,
        coveredBytes: end,
        lineStart,
        modifiedNs: String(mtimeNs),
        tail: tailBefore(descriptor, lineStart, TAIL_BYTES),
      };
      const done = {
        channelId,
        segment: file.segment,
        from,
        to,
        ...(replaceFrom === undefined ? {} : { replaceFrom }),
        rows,
      };
      from = to;
      replaceFrom = undefined;
      rows = [];
      bytes = 0;
      return done;
    };
    for (const line of linesOf(descriptor, start, Number(size))) {
      if (line.bytes > 0) {
        for (const row of turnRecordRowsOfLine(line.text, channelId, line)) {
          rows.push(row);
          bytes += [row.record, row.userText, row.assistantText]
            .reduce((sum, text) => sum + (typeof text === 'string' ? text.length : 0), 0);
        }
      }
      end = line.offset + line.bytes + (line.ended ? 1 : 0);
      lineStart = line.ended ? end : line.offset;
      if (rows.length >= STEP_ROWS || bytes >= STEP_BYTES) yield step();
    }
    if (from?.coveredBytes !== end || from.modifiedNs !== String(mtimeNs)) yield step();
  } finally {
    closeSync(descriptor);
  }
}

/** The tail of what stands before `position`, over at most `length` bytes. */
function tailBefore(descriptor: number, position: number, length: number): string {
  const bytes = Buffer.alloc(Math.min(position, length));
  readSync(descriptor, bytes, 0, bytes.length, position - bytes.length);
  return tailOf(bytes);
}

/** Reads one line back from its place. */
export async function readTurnRecordLine(
  sessionsDir: string,
  channelId: string,
  place: TurnRecordPlace,
): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    const file = listTurnRecordFiles(sessionsDir, [channelId]).get(channelId)!
      .find(({ segment }) => segment === place.segment);
    if (!file) throw new Error(`Turn record file ${String(place.segment)} of ${channelId} is gone`);
    try {
      const handle = await open(file.path, 'r');
      try {
        const line = Buffer.alloc(place.bytes);
        const { bytesRead } = await handle.read(line, 0, line.length, place.offset);
        return line.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch (error) {
      // A full file gets its number as name; it is found under that then.
      if (!isMissing(error) || attempt === LISTING_ATTEMPTS) throw error;
    }
  }
}

interface Line extends Pick<TurnRecordPlace, 'offset' | 'bytes'> {
  /** The line without its newline; only the beginning of one no record can be as long as. */
  readonly text: Buffer;
  /** Only the last line may lack its newline. */
  readonly ended: boolean;
}

function* linesOf(descriptor: number, start: number, end: number): Generator<Line> {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let parts: Buffer[] = [];
  let offset = start;
  const line = (at: number, ended: boolean): Line => {
    const bytes = at - offset;
    const text = bytes > LINE_MAX_BYTES ? parts[0]!.subarray(0, LINE_BEGINNING_BYTES) : Buffer.concat(parts);
    const done = { offset, bytes, text, ended };
    parts = [];
    offset = at + 1;
    return done;
  };
  let position = start;
  while (position < end) {
    const length = readSync(descriptor, chunk, 0, Math.min(chunk.length, end - position), position);
    if (length === 0) break;
    const read = chunk.subarray(0, length);
    let from = 0;
    for (let at = read.indexOf(NEWLINE_BYTE); at !== -1; at = read.indexOf(NEWLINE_BYTE, from)) {
      parts.push(read.subarray(from, at));
      yield line(position + at, true);
      from = at + 1;
    }
    if (position - offset <= LINE_MAX_BYTES) parts.push(Buffer.from(read.subarray(from)));
    position += length;
  }
  if (position > offset) yield line(position, false);
}
