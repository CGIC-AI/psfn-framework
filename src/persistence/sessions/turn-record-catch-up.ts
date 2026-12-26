import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createComponentLogger } from '../../shared/logger.js';
import { settledOrAborted } from '../../shared/utils/abort-signal.js';
import type {
  TurnRecordCoverage,
  TurnRecordCoverageStep,
  TurnRecordRows,
} from './turn-record-rows.js';

const log = createComponentLogger('TurnRecords');

/** Reads record files somewhere it holds nobody up. */
export interface TurnRecordReading {
  /** What the files of a channel hold beyond `covered`. Leaving the iteration ends the reading. */
  read(channelId: string, covered: readonly TurnRecordCoverage[]): AsyncIterable<TurnRecordCoverageStep>;
  /** Nothing more is to be read for now. */
  close(): void;
}

/** What the helper process is told: a channel to read, whether to go on after a step. */
export type TurnRecordReadingRequest =
  | { readonly sessionsDir: string; readonly channelId: string; readonly covered: readonly TurnRecordCoverage[] }
  | { readonly goOn: boolean };

export type TurnRecordReadingReply =
  | { readonly step: TurnRecordCoverageStep }
  | { readonly done: true }
  | { readonly error: { readonly message: string; readonly code?: string; readonly stack?: string } };

/** Reads in a process of its own, which is started when there is something to read. */
export function createTurnRecordReadingProcess(sessionsDir: string): TurnRecordReading {
  let helper: ChildProcess | null = null;
  const start = (): ChildProcess => {
    const extension = extname(fileURLToPath(import.meta.url));
    const child = fork(
      fileURLToPath(new URL(`./turn-record-recovery-worker${extension}`, import.meta.url)),
      [],
      {
        execArgv: extension === '.ts' ? ['--no-warnings', '--import', 'tsx'] : ['--no-warnings'],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    );
    child.once('exit', () => { if (helper === child) helper = null; });
    // Whoever waits for a reply hears of it too; without a listener it would end this process.
    child.on('error', error => { log.warn('the process that reads turn records failed', { error: error.message }); });
    return child;
  };
  /** Sends a request and waits for its reply; a helper that ends instead is an error. */
  const request = async (child: ChildProcess, message: TurnRecordReadingRequest): Promise<TurnRecordReadingReply> => {
    const over = new AbortController();
    try {
      const reply = once(child, 'message', over) as Promise<[TurnRecordReadingReply]>;
      const end = once(child, 'exit', over).then(([code, signal]) => {
        throw new Error(`The process that reads turn records ended early (${String(code ?? signal)})`);
      });
      child.send(message);
      return (await Promise.race([reply, end]))[0];
    } finally {
      over.abort();
    }
  };
  return {
    async *read(channelId, covered) {
      helper ??= start();
      const child = helper;
      let reply = await request(child, { sessionsDir, channelId, covered });
      let finished = false;
      try {
        while ('step' in reply) {
          yield reply.step;
          reply = await request(child, { goOn: true });
        }
        finished = true;
      } finally {
        if (!finished && child.connected) await request(child, { goOn: false });
      }
      if ('error' in reply) {
        throw Object.assign(new Error(reply.error.message), reply.error);
      }
    },
    close: () => {
      if (helper?.connected) helper.disconnect();
      helper = null;
    },
  };
}

interface Wanted {
  waiters: number;
  readonly read: PromiseWithResolvers<void>;
}

/**
 * Brings the database up to what the record files hold. That is the only
 * reading of them in normal operation: once everything when a companion first
 * runs with this copy, later what another release or a failed row left behind.
 * One channel is read after the other, and only while somebody waits for it.
 */
export class TurnRecordCatchUp {
  private readonly wanted = new Map<string, Wanted>();
  private running = false;

  constructor(
    private readonly rows: Pick<TurnRecordRows, 'coverage' | 'takeOver'>,
    private readonly reading: TurnRecordReading,
  ) {}

  /** Resolves when the files of these channels have been gone through once. */
  async read(channelIds: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const asked = channelIds.map((channelId) => {
      const channel = this.wanted.get(channelId) ?? { waiters: 0, read: Promise.withResolvers<void>() };
      channel.waiters += 1;
      // The channel asked for last is read next: a job after an answer goes
      // before the round over all channels that a first start makes.
      this.wanted.delete(channelId);
      this.wanted.set(channelId, channel);
      return channel;
    });
    const all = Promise.all(asked.map(channel => channel.read.promise)).then(() => undefined);
    if (!this.running) void this.run();
    try {
      await settledOrAborted(all, signal);
    } finally {
      all.catch(() => undefined); // Nobody is left to hear about it after an abort.
      for (const channel of asked) channel.waiters -= 1;
    }
    signal?.throwIfAborted();
  }

  private async run(): Promise<void> {
    this.running = true;
    for (let next = this.next(); next; next = this.next()) {
      const [channelId, channel] = next;
      try {
        await this.readChannel(channelId, channel);
        channel.read.resolve();
      } catch (error) {
        channel.read.reject(error);
      }
      if (this.wanted.get(channelId) === channel) this.wanted.delete(channelId);
    }
    this.running = false;
    this.reading.close();
  }

  private next(): [string, Wanted] | undefined {
    for (const [channelId, { waiters }] of this.wanted) {
      if (waiters === 0) this.wanted.delete(channelId);
    }
    return [...this.wanted].at(-1);
  }

  private async readChannel(channelId: string, channel: Wanted): Promise<void> {
    const { covered } = await this.rows.coverage([channelId]);
    let lines = 0;
    for await (const step of this.reading.read(channelId, covered)) {
      // Another process may read the same files; whose step counts goes on.
      if (!await this.rows.takeOver(step) || channel.waiters === 0) break;
      lines += step.rows.length;
      for (const row of step.rows) {
        if (row.record !== null && row.handoffFingerprint !== '') continue;
        log.error(row.record === null ? 'turn_record_line_quarantined' : 'turn_record_handoff_unusable', {
          channelId,
          segment: step.segment,
          offset: row.offset,
          bytes: row.bytes,
        });
      }
    }
    log.info('read turn records into the database', { channelId, lines });
  }
}
