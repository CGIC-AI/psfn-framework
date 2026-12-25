// ── Observations run beside the work they watch ──
//
// In the global 'shadow' mode CogSec holds nothing back, so nothing may wait
// for it either. Where a composition runs in shadow mode it hands its checks
// and their records to a queue like this one instead of awaiting them.

import { setImmediate as nextMacrotask, setTimeout as delay } from 'node:timers/promises';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const log = createComponentLogger('CogSecObservation');

/** How long a stopping process waits for work that only watches. */
export const OBSERVATION_SHUTDOWN_GRACE_MS = 1_000;

export interface ObservationQueueOptions<Purpose extends string = string> {
  /** Waiting and running observations together; one more is dropped and logged. */
  maxItems: number;
  /** Bytes those observations may keep alive together. */
  maxBytes: number;
  /**
   * Carries out one observation. Default: one after the other, so that records
   * never take more than one of the few database connections from a turn.
   */
  execute?: <T>(observe: () => Promise<T>) => Promise<T>;
  /** Told about every observation that was dropped or failed, except at shutdown. */
  onLost?: (purpose: Purpose, reason: string) => void;
}

export interface ObservationQueue<Purpose extends string = string> {
  /**
   * Starts `observe` once the caller has moved on. Never rejects: null means
   * the observation was dropped, failed or left behind, and the log says which.
   */
  run<T>(purpose: Purpose, observe: () => Promise<T>, bytes?: number): Promise<T | null>;
  /** Resolves once no observation is waiting or running. */
  settled(): Promise<void>;
  /**
   * For shutdown: takes nothing new, waits at most `graceMs` for the rest and
   * then gives up on it. Those who wait for an observation get to act on its
   * end before this resolves.
   */
  close(graceMs: number): Promise<void>;
}

function oneAfterTheOther(): NonNullable<ObservationQueueOptions['execute']> {
  let last: Promise<unknown> = Promise.resolve();
  return observe => {
    const current = last.then(observe);
    last = current.catch(() => undefined);
    return current;
  };
}

export function createObservationQueue<Purpose extends string = string>(
  options: ObservationQueueOptions<Purpose>,
): ObservationQueue<Purpose> {
  const execute = options.execute ?? oneAfterTheOther();
  /** Open observations, each with the way to give up on it. */
  const open = new Map<Promise<unknown>, () => void>();
  let openBytes = 0;
  let dropped = 0;
  let closed = false;

  const settled = async (): Promise<void> => {
    while (open.size > 0) await Promise.all(open.keys());
  };

  return {
    run<T>(purpose: Purpose, observe: () => Promise<T>, bytes = 0): Promise<T | null> {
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
      const end = Promise.withResolvers<T | null>();
      const item = end.promise.finally(() => {
        openBytes -= bytes;
        open.delete(item);
      });
      open.set(item, () => { end.resolve(null); });
      // The macrotask lets the caller use its answer before a scan takes the
      // event loop.
      void nextMacrotask()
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
        .then(end.resolve);
      return item;
    },
    settled,
    async close(graceMs) {
      closed = true;
      if (open.size === 0) return;
      await Promise.race([settled(), delay(graceMs, undefined, { ref: false })]);
      if (open.size > 0) {
        log.warn('CogSec observations left behind at shutdown', { openItems: open.size });
        for (const giveUp of open.values()) giveUp();
      }
      await nextMacrotask();
    },
  };
}
