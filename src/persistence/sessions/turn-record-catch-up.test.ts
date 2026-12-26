import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTurnRecordRows } from '../../test-support/in-memory-turn-record-rows.js';
import { recordedTurn } from '../../test-support/recorded-turns.js';
import {
  createTurnRecordReadingProcess,
  TurnRecordCatchUp,
  type TurnRecordReading,
  type TurnRecordReadingReply,
} from './turn-record-catch-up.js';
import type { TurnRecordCoverage, TurnRecordCoverageStep } from './turn-record-rows.js';
import { appendTurnRecordWithRotation } from './turn-records.js';

function coverageOf(coveredBytes: number): TurnRecordCoverage {
  return { segment: 1, inode: '1', coveredBytes, lineStart: coveredBytes, modifiedNs: '1', tail: '' };
}

/** Files of two steps each. A step comes when the test lets it. */
class ReadingOnDemand implements TurnRecordReading {
  readonly begun: { channelId: string; from: number }[] = [];
  readonly close = vi.fn();
  private steps: (() => void)[] = [];

  async *read(channelId: string, covered: readonly TurnRecordCoverage[]): AsyncGenerator<TurnRecordCoverageStep> {
    const start = covered[0]?.coveredBytes ?? 0;
    this.begun.push({ channelId, from: start });
    for (let bytes = start; bytes < 200; bytes += 100) {
      await new Promise<void>((resolve) => { this.steps.push(resolve); });
      yield {
        channelId,
        segment: 1,
        from: bytes === 0 ? null : coverageOf(bytes),
        to: coverageOf(bytes + 100),
        rows: [],
      };
    }
  }

  /** Lets the next step come, once one is waited for. */
  async step(): Promise<void> {
    await vi.waitFor(() => { expect(this.steps).not.toHaveLength(0); });
    this.steps.shift()!();
  }
}

describe('reading record files into the database', () => {
  let rows: InMemoryTurnRecordRows;
  let reading: ReadingOnDemand;
  let catchUp: TurnRecordCatchUp;

  beforeEach(() => {
    rows = new InMemoryTurnRecordRows();
    reading = new ReadingOnDemand();
    catchUp = new TurnRecordCatchUp(rows, reading);
  });

  it('goes to the channel that was asked for last, as soon as it is through with one', async () => {
    const round = catchUp.read(['a', 'b', 'c']);
    await reading.step();
    const job = catchUp.read(['a']);
    await reading.step();
    await reading.step();
    await reading.step();
    await job;
    await reading.step();
    await reading.step();
    await round;

    expect(reading.begun.map(({ channelId }) => channelId)).toEqual(['c', 'a', 'b']);
    expect(reading.close).toHaveBeenCalledOnce();
  });

  it('reads a channel once for all who wait for it', async () => {
    const all = Promise.all([catchUp.read(['a']), catchUp.read(['a']), catchUp.read(['a'])]);
    await reading.step();
    await reading.step();
    await all;

    expect(reading.begun).toEqual([{ channelId: 'a', from: 0 }]);
  });

  it('stops after a step when nobody waits any more, and goes on from there later', async () => {
    const controller = new AbortController();
    const given = catchUp.read(['a'], controller.signal);
    await vi.waitFor(() => { expect(reading.begun).toHaveLength(1); });
    controller.abort(new Error('the turn is over'));
    await expect(given).rejects.toThrow('the turn is over');
    await reading.step();
    await vi.waitFor(() => { expect(reading.close).toHaveBeenCalledOnce(); });

    const later = catchUp.read(['a']);
    await reading.step();
    await later;

    expect(reading.begun).toEqual([{ channelId: 'a', from: 0 }, { channelId: 'a', from: 100 }]);
  });

  it('never begins with a channel that nobody waits for any more', async () => {
    const controller = new AbortController();
    const busy = catchUp.read(['a']);
    const given = catchUp.read(['b'], controller.signal);
    controller.abort(new Error('the turn is over'));
    await expect(given).rejects.toThrow('the turn is over');
    await reading.step();
    await reading.step();
    await busy;

    expect(reading.begun.map(({ channelId }) => channelId)).toEqual(['a']);
  });

  it('leaves the rest to another process that counted a step first', async () => {
    vi.spyOn(rows, 'takeOver').mockResolvedValueOnce(false);
    const read = catchUp.read(['a']);
    await reading.step();
    await read;

    expect(await rows.coverage(['a'])).toEqual({ covered: [], rows: [] });
  });

  it('tells who waits when it fails, and tries again for the next', async () => {
    vi.spyOn(rows, 'takeOver').mockRejectedValueOnce(new Error('the database is away'));
    const failed = expect(catchUp.read(['a'])).rejects.toThrow('the database is away');
    const other = catchUp.read(['b']);
    await reading.step();
    await failed;
    await reading.step();
    await reading.step();
    await other;

    const again = catchUp.read(['a']);
    await reading.step();
    await reading.step();
    await again;
    expect((await rows.coverage(['a', 'b'])).covered.map(file => file.coveredBytes)).toEqual([200, 200]);
  });
});

describe('the process that reads record files', () => {
  let sessionsDir: string;

  beforeEach(() => {
    sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-reading-'));
    for (const index of [1, 2, 3]) {
      // Every record in a file of its own.
      appendTurnRecordWithRotation(sessionsDir, recordedTurn(index, { channelId: 'api:reading' }), 8);
    }
    return () => { rmSync(sessionsDir, { recursive: true, force: true }); };
  });

  it('reads one channel after the other, and stops where it is told to', async () => {
    const reading = createTurnRecordReadingProcess(sessionsDir);
    try {
      const segments: number[] = [];
      for await (const step of reading.read('api:reading', [])) {
        segments.push(step.segment);
        if (step.segment === 2) break;
      }
      for await (const step of reading.read('api:reading', [])) segments.push(step.segment);
      for await (const step of reading.read('api:unknown', [])) segments.push(step.segment);

      expect(segments).toEqual([1, 2, 1, 2, 3]);
    } finally {
      reading.close();
    }
  });

  it('starts from its compiled file', async () => {
    const cacheRoot = join(process.cwd(), 'node_modules', '.cache');
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, 'psfn-turn-record-reading-'));
    try {
      await build({
        entry: { worker: join(process.cwd(), 'src/persistence/sessions/turn-record-recovery-worker.ts') },
        outDir: buildDir,
        clean: false,
        dts: false,
        format: ['esm'],
        target: 'node24',
        splitting: false,
        skipNodeModulesBundle: true,
        silent: true,
      });
      const child = fork(join(buildDir, 'worker.js'), [], {
        execArgv: ['--no-warnings'],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const replies: TurnRecordReadingReply[] = [];
      child.on('message', (reply: TurnRecordReadingReply) => {
        replies.push(reply);
        if ('step' in reply) child.send({ goOn: true });
        else child.disconnect();
      });
      child.send({ sessionsDir, channelId: 'api:reading', covered: [] });

      expect((await once(child, 'exit'))[0]).toBe(0);
      expect(replies.map(reply => ('step' in reply ? reply.step.rows.length : reply)))
        .toEqual([1, 1, 1, { done: true }]);
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
  });
});
