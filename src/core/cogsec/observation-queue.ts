// ── Observations run beside the work they watch ──
//
// In the global 'shadow' mode CogSec holds nothing back, so nothing may wait
// for it either. Where a composition runs in shadow mode it hands its checks
// and their records to a queue like this one instead of awaiting them.
//
// A queue carries them out one after the other: its records never take more than
// one of the few database connections from a turn, and its waiting checks take
// no place in a pool that others share.

import { setImmediate as nextMacrotask, setTimeout as delay } from 'node:timers/promises';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const log = createComponentLogger('CogSecObservation');

export interface ObservationQueueOptions<Purpose extends string = string> {
  /** Waiting and running observations together; one more is dropped and logged. */
  maxItems: number;
  /** Bytes those observations may keep alive together. */
  maxBytes: number;
  /** Runs the observation whose turn it is, in a shared pool for example. */
  execute?: <T>(observe: () => Promise<T>) => Promise<T>;
  /** Told about every observation that was dropped or failed, except at shutdown. */
  onLost?: (purpose: Purpose, reason: string) => void;
}

export interface ObservationQueue<Purpose extends string = string> {
  /**
   * Starts `observe` once the caller has moved on. Never rejects: null means
   * the observation was dropped or failed, and the log says which.
   */
  run<T>(purpose: Purpose, observe: () => Promise<T>, bytes?: number): Promise<T | null>;
  /** Resolves once no observation is waiting or running. */
  settled(): Promise<void>;
  /** For shutdown: takes nothing new and waits at most `graceMs` for the rest. */
  close(graceMs: number): Promise<void>;
}

export function createObservationQueue<Purpose extends string = string>(
  options: ObservationQueueOptions<Purpose>,
): ObservationQueue<Purpose> {
  const execute: NonNullable<ObservationQueueOptions['execute']> = options.execute
    ?? (observe => observe());
  const open = new Set<Promise<unknown>>();
  let last: Promise<unknown> = Promise.resolve();
  let openBytes = 0;
  let dropped = 0;
  let closed = false;

  const settled = async (): Promise<void> => {
    while (open.size > 0) await Promise.all(open);
  };

  return {
    run(purpose, observe, bytes = 0) {
      if (closed || open.size >= options.maxItems || openBytes + bytes > options.maxBytes) {
        dropped += 1;
        const reason = closed ? 'shutting_down' : 'queue_full';
        log.warn('CogSec observation dropped', {
          purpose,
          reason,
          openItems: open.size,
          openBytes,
          droppedTotal: dropped,
        });
        if (!closed) options.onLost?.(purpose, reason);
        return Promise.resolve(null);
      }
      openBytes += bytes;
      // The macrotask lets the caller use its answer before a scan takes the
      // event loop.
      const item = last
        .then(() => nextMacrotask())
        .then(() => execute(observe))
        .catch((error: unknown) => {
          // close() has already named what a shutdown leaves behind.
          if (!closed) {
            const reason = toErrorMessage(error);
            log.error('CogSec observation failed', { purpose, error: reason });
            options.onLost?.(purpose, reason);
          }
          return null;
        })
        .finally(() => {
          openBytes -= bytes;
          open.delete(item);
        });
      last = item;
      open.add(item);
      return item;
    },
    settled,
    async close(graceMs) {
      closed = true;
      await Promise.race([settled(), delay(graceMs, undefined, { ref: false })]);
      if (open.size > 0) {
        log.warn('CogSec observations left behind at shutdown', { openItems: open.size });
      }
    },
  };
}
