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
  /** The companion whose observations these are, for the log. */
  companionId?: string;
  /**
   * Told about every observation that was lost, except at shutdown: dropped
   * for want of room, or failed.
   */
  onLost?: (purpose: Purpose, how: 'dropped' | 'failed', error: string) => void;
}

export interface ObservationQueue<Purpose extends string = string> {
  /**
   * Starts `observe` once the caller has moved on. Never rejects: null means
   * the observation was dropped or failed. The log says which, and names the
   * envelope it belongs to, or the turn.
   */
  run<T>(
    purpose: Purpose,
    observe: () => Promise<T>,
    bytes?: number,
    envelopeId?: string,
    turnId?: string,
  ): Promise<T | null>;
  /** Resolves once no observation is waiting or running: false after `close`. */
  settled(): Promise<boolean>;
  /**
   * For shutdown: takes nothing new and waits at most `graceMs` for the rest.
   * What has not started by then never does.
   */
  close(graceMs: number): Promise<void>;
}

export function createObservationQueue<Purpose extends string = string>(
  options: ObservationQueueOptions<Purpose>,
): ObservationQueue<Purpose> {
  const execute: NonNullable<ObservationQueueOptions['execute']> = options.execute
    ?? (observe => observe());
  const owner = options.companionId ? { companionId: options.companionId } : {};
  const open = new Set<Promise<unknown>>();
  let last: Promise<unknown> = Promise.resolve();
  let openBytes = 0;
  let dropped = 0;
  let closing: Promise<void> | undefined;
  let leftBehind = false;

  const settled = async (): Promise<boolean> => {
    while (open.size > 0) await Promise.all(open);
    return !closing;
  };

  return {
    run(purpose, observe, bytes = 0, envelopeId, turnId) {
      const subject = {
        purpose,
        ...owner,
        ...(envelopeId ? { envelopeId } : {}),
        ...(turnId ? { turnId } : {}),
      };
      if (closing || open.size >= options.maxItems || openBytes + bytes > options.maxBytes) {
        dropped += 1;
        const reason = closing ? 'shutting_down' : 'queue_full';
        log.warn('CogSec observation dropped', {
          ...subject,
          reason,
          openItems: open.size,
          openBytes,
          droppedTotal: dropped,
        });
        if (!closing) options.onLost?.(purpose, 'dropped', reason);
        return Promise.resolve(null);
      }
      openBytes += bytes;
      // The macrotask lets the caller use its answer before a scan takes the
      // event loop.
      const item = last
        .then(() => nextMacrotask())
        .then(() => (leftBehind ? null : execute(observe)))
        .catch((error: unknown) => {
          log.error('CogSec observation failed', { ...subject, error });
          if (!closing) options.onLost?.(purpose, 'failed', toErrorMessage(error));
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
    close(graceMs) {
      closing ??= Promise.race([settled(), delay(graceMs, undefined, { ref: false })]).then(() => {
        leftBehind = true;
        if (open.size > 0) {
          log.warn('CogSec observations left behind at shutdown', { ...owner, openItems: open.size });
        }
      });
      return closing;
    },
  };
}
