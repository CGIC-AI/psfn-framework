import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import { recordedTurn, turnIdOf } from '../../test-support/recorded-turns.js';
import {
  coversTurnRecordFiles,
  listTurnRecordFiles,
  readTurnRecordFiles,
  readTurnRecordLine,
} from './turn-record-files.js';
import type { TurnRecordCoverage, TurnRecordCoverageStep } from './turn-record-rows.js';
import { appendTurnRecordWithRotation, turnRecordsDir } from './turn-records.js';

/** Armed, the next opening of this file finds it renamed by a rotation. */
const renamedBeforeOpening = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((path, flags, mode) => {
      if (path === renamedBeforeOpening.path) {
        renamedBeforeOpening.path = null;
        actual.renameSync(path, String(path).replace(/\.jsonl$/u, '.00001.jsonl'));
      }
      return actual.openSync(path, flags, mode);
    }) as typeof actual.openSync,
  };
});

const CHANNEL = 'api:files';
let sessionsDir: string;
let active: string;

beforeEach(() => {
  sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-files-'));
  mkdirSync(turnRecordsDir(sessionsDir), { recursive: true });
  active = join(turnRecordsDir(sessionsDir), 'api%3Afiles.jsonl');
});

afterEach(() => {
  rmSync(sessionsDir, { recursive: true, force: true });
});

function recordOf(index: number, content = `message ${String(index)}`): TurnRecord {
  return recordedTurn(index, {
    channelId: CHANNEL,
    userMessage: { role: 'user', content, timestamp: index, sessionEntryId: 2 * index + 1 },
    assistantMessage: undefined,
  });
}

function lineOf(index: number, content?: string): string {
  return `${JSON.stringify(recordOf(index, content))}\n`;
}

/** What the database knows, moved on by each step as the tables are. */
class Known {
  covered: TurnRecordCoverage[] = [];
  rows: { segment: number; offset: number; turnId: string | null; isReadable: boolean }[] = [];

  take({ segment, from, to, replaceFrom, rows }: TurnRecordCoverageStep): void {
    expect(this.covered.find(file => file.segment === segment)).toEqual(from ?? undefined);
    this.covered = [...this.covered.filter(file => file.segment !== segment), ...(to ? [to] : [])];
    this.rows = this.rows.filter(row => (
      row.segment !== segment || replaceFrom === undefined || row.offset < replaceFrom
    ));
    this.rows.push(...rows.map(({ offset, turnId, record }) => ({ segment, offset, turnId, isReadable: record !== null })));
    this.rows.sort((left, right) => left.segment - right.segment || left.offset - right.offset);
  }

  /** Reads what is new and tells the steps. */
  catchUp(): TurnRecordCoverageStep[] {
    const steps: TurnRecordCoverageStep[] = [];
    for (const step of readTurnRecordFiles(sessionsDir, CHANNEL, this.covered)) {
      this.take(step);
      steps.push(step);
    }
    expect(this.isCurrent()).toBe(true);
    return steps;
  }

  isCurrent(): boolean {
    return coversTurnRecordFiles(this.covered, listTurnRecordFiles(sessionsDir, [CHANNEL]).get(CHANNEL)!);
  }

  get turnIds(): (string | null)[] {
    return this.rows.map(row => row.turnId);
  }
}

/** What somebody finds who reads all files for the first time. */
function readAnew(): Known {
  const known = new Known();
  known.catchUp();
  return known;
}

describe('reading what the database lacks of the record files', () => {
  it('reads nothing at all when it lacks nothing', () => {
    writeFileSync(active, lineOf(1) + lineOf(2));
    const known = readAnew();

    expect(known.turnIds).toEqual([turnIdOf(1), turnIdOf(2)]);
    expect(known.catchUp()).toEqual([]);
  });

  it('reads only the lines that a file grew by', () => {
    writeFileSync(active, lineOf(1) + lineOf(2));
    const known = readAnew();
    appendFileSync(active, lineOf(3));

    const [step, ...more] = known.catchUp();

    expect(more).toEqual([]);
    expect(step!.replaceFrom).toBeUndefined();
    expect(step!.rows.map(row => row.turnId)).toEqual([turnIdOf(3)]);
    expect(known.rows).toEqual(readAnew().rows);
  });

  const rewritten = (): void => {
    writeFileSync(`${active}.new`, readFileSync(active));
    renameSync(`${active}.new`, active);
  };
  it.each([
    ['replaced by another one', rewritten],
    ['replaced by a longer one', () => { rewritten(); appendFileSync(active, lineOf(4)); }],
    ['cut shorter', () => { writeFileSync(active, lineOf(1)); }],
    ['changed inside', () => {
      writeFileSync(active, readFileSync(active, 'utf8').replaceAll(turnIdOf(2), turnIdOf(7)));
    }],
    ['changed near its end before it grew', () => {
      writeFileSync(active, readFileSync(active, 'utf8').replaceAll(turnIdOf(2), turnIdOf(7)) + lineOf(4));
    }],
    ['touched', () => { utimesSync(active, new Date(0), new Date(0)); }],
  ])('reads a file from its beginning again that was %s', (_what, change) => {
    writeFileSync(active, lineOf(1) + lineOf(2) + lineOf(3));
    // Written a while ago: two changes in one tick of the clock look like one.
    utimesSync(active, new Date(1_742_000_000_000), new Date(1_742_000_000_000));
    const known = readAnew();
    change();
    expect(known.isCurrent()).toBe(false);

    const [first] = known.catchUp();

    expect(first!.replaceFrom).toBe(0);
    expect(known.rows).toEqual(readAnew().rows);
  });

  it('reads a grown file from its beginning when it is known to have been changed before', () => {
    writeFileSync(active, lineOf(1));
    const known = readAnew();
    known.covered = known.covered.map(file => ({ ...file, tail: '' }));
    appendFileSync(active, lineOf(2));

    expect(known.catchUp()[0]!.replaceFrom).toBe(0);
    expect(known.rows).toEqual(readAnew().rows);
  });

  it('forgets a file that is gone', () => {
    writeFileSync(active, lineOf(1));
    const known = readAnew();
    rmSync(active);

    known.catchUp();

    expect(known.rows).toEqual([]);
    expect(known.covered).toEqual([]);
  });

  it('counts an unfinished last line as damaged until it is finished', () => {
    const second = lineOf(2);
    writeFileSync(active, lineOf(1) + second.slice(0, 200));
    const known = readAnew();
    expect(known.rows.map(row => [row.turnId, row.isReadable])).toEqual([[turnIdOf(1), true], [turnIdOf(2), false]]);

    appendFileSync(active, second.slice(200));
    const [step] = known.catchUp();

    expect(step!.rows).toHaveLength(1);
    expect(known.rows.map(row => [row.turnId, row.isReadable])).toEqual([[turnIdOf(1), true], [turnIdOf(2), true]]);
    expect(known.rows).toEqual(readAnew().rows);
  });

  it('gives empty lines no row', () => {
    writeFileSync(active, `\n${lineOf(1)}\n\n${lineOf(2)}`);
    expect(readAnew().turnIds).toEqual([turnIdOf(1), turnIdOf(2)]);
  });

  it('reads a character that lies across two chunks', async () => {
    // Every start of the first character differs, so in one of them the edge of a chunk cuts one.
    for (const shift of ['', 'a', 'aa']) {
      const content = shift + '\u{1F33F}\u20AC'.repeat(200_000);
      writeFileSync(active, lineOf(1, content));
      const [step] = readTurnRecordFiles(sessionsDir, CHANNEL, []);
      expect(step!.rows[0]!.userText === content).toBe(true);
    }
  });

  it('keeps only the beginning of a line that no record can be as long as', () => {
    appendFileSync(active, JSON.stringify(recordOf(1)).slice(0, 200));
    const lineBytes = 129 * 1024 * 1024;
    truncateSync(active, lineBytes);
    appendFileSync(active, `\n${lineOf(2)}`);

    const known = readAnew();

    expect(known.rows).toEqual([
      { segment: 1, offset: 0, turnId: turnIdOf(1), isReadable: false },
      { segment: 1, offset: lineBytes + 1, turnId: turnIdOf(2), isReadable: true },
    ]);
  });
});

describe('the steps in which files are read', () => {
  it('stand on each other, so that whoever stops goes on from there', () => {
    writeFileSync(active, Array.from({ length: 450 }, (_, index) => lineOf(index)).join(''));
    const whole = readAnew();
    const known = new Known();
    let steps = 0;

    while (!known.isCurrent()) {
      const [step] = readTurnRecordFiles(sessionsDir, CHANNEL, known.covered);
      known.take(step!);
      steps += 1;
    }

    expect(steps).toBeGreaterThan(2);
    expect(known).toEqual(whole);
  });

  it('are small where the records are large', () => {
    writeFileSync(active, [1, 2, 3, 4].map(index => lineOf(index, 'x'.repeat(800_000))).join(''));
    expect([...readTurnRecordFiles(sessionsDir, CHANNEL, [])].map(step => step.rows.length)).toEqual([2, 2]);
  });
});

describe('the numbers of the record files', () => {
  it('stay the same when a full file gets its number as name', () => {
    appendTurnRecordWithRotation(sessionsDir, recordOf(1), 8);
    const known = readAnew();

    // The next record finds the file full, renames it and begins another.
    appendTurnRecordWithRotation(sessionsDir, recordOf(2), 8);
    const steps = known.catchUp();

    expect(steps.map(step => [step.segment, step.from])).toEqual([[2, null]]);
    expect(known.rows).toEqual(readAnew().rows);
    expect(known.rows.map(row => row.segment)).toEqual([1, 2]);
  });

  it('count a file once that a rotation left under both its names', () => {
    writeFileSync(active, lineOf(1));
    const known = readAnew();
    linkSync(active, active.replace(/\.jsonl$/u, '.00001.jsonl'));

    expect(known.isCurrent()).toBe(true);
    expect(readAnew().rows).toEqual(known.rows);
  });

  it('leave out a file with nothing in it', () => {
    writeFileSync(active, '');
    expect(listTurnRecordFiles(sessionsDir, [CHANNEL]).get(CHANNEL)).toEqual([]);
    expect(readAnew().covered).toEqual([]);
  });

  it('belong to one channel, whatever the names of others are like', () => {
    writeFileSync(active, lineOf(1));
    writeFileSync(join(turnRecordsDir(sessionsDir), 'api%3Afiles.more.jsonl'), 'another channel\n');
    writeFileSync(join(turnRecordsDir(sessionsDir), 'api%3Afiles.more.00001.jsonl'), 'another channel\n');
    writeFileSync(join(turnRecordsDir(sessionsDir), 'api%3Afiles.00001.jsonl.quarantine'), 'a receipt\n');

    expect(listTurnRecordFiles(sessionsDir, [CHANNEL]).get(CHANNEL)!.map(file => file.path)).toEqual([active]);
  });

  it('are none where nothing was ever recorded', () => {
    rmSync(turnRecordsDir(sessionsDir), { recursive: true });
    expect(listTurnRecordFiles(sessionsDir, [CHANNEL, 'api:other'])).toEqual(new Map([[CHANNEL, []], ['api:other', []]]));
  });
});

describe('a file that is renamed while it is looked for', () => {
  it('is left for the next look by the reading', () => {
    writeFileSync(active, lineOf(1));
    renamedBeforeOpening.path = active;

    expect([...readTurnRecordFiles(sessionsDir, CHANNEL, [])]).toEqual([]);

    expect(readAnew().turnIds).toEqual([turnIdOf(1)]);
  });

  it('still gives the one line that is asked for', async () => {
    writeFileSync(active, lineOf(1) + lineOf(2));
    const { rows: [, second] } = readAnew();
    renameSync(active, active.replace(/\.jsonl$/u, '.00001.jsonl'));
    appendFileSync(active, lineOf(3));

    const line = await readTurnRecordLine(sessionsDir, CHANNEL, {
      segment: 1,
      offset: second!.offset,
      bytes: statSync(active.replace(/\.jsonl$/u, '.00001.jsonl')).size - second!.offset - 1,
    });

    expect(JSON.parse(line.toString('utf8'))).toEqual(recordOf(2));
  });

  it('is an error when it is gone for good', async () => {
    await expect(readTurnRecordLine(sessionsDir, CHANNEL, { segment: 1, offset: 0, bytes: 1 }))
      .rejects.toThrow('Turn record file 1 of api:files is gone');
  });
});
