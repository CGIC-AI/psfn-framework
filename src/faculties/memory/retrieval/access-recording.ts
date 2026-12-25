import { createComponentLogger } from '../../../shared/logger.js';
import type { MemoryAccess, MemoryStorePort } from '../memory-store-port.js';

const log = createComponentLogger('Retrieval');

/**
 * Writes the access counters of recalled memories after the search that recalled
 * them has returned. The memories were read and authorized before, so neither a
 * failure nor a skipped memory costs more than a counter. Skips are ordinary: a
 * contact may recall more than it may update, shared rooms for example, and
 * another transaction may be changing a memory.
 */
export class MemoryAccessRecorder {
  private lastWrite: Promise<void> = Promise.resolve();

  /** `store` carries the authorization of the turn that searched. */
  record(
    store: Pick<MemoryStorePort, 'recordMemoryAccess'>,
    channelId: string,
    access: MemoryAccess,
  ): void {
    // The store lets every read wait for the writes it already has. Handing it
    // the next one only when the last is done keeps that wait to a single write.
    this.lastWrite = this.lastWrite
      .then(() => writeAccess(store, channelId, access))
      // Only a log line that could not be written rejects here, and the logger
      // has reported that on stderr. Left in the chain, it would end the
      // counting for good.
      .catch(() => undefined);
  }

  /** Waits for everything recorded so far; false when `timeoutMs` ran out first. */
  async drain({ timeoutMs }: { timeoutMs: number }): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([this.lastWrite.then(() => true as const), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function writeAccess(
  store: Pick<MemoryStorePort, 'recordMemoryAccess'>,
  channelId: string,
  access: MemoryAccess,
): Promise<void> {
  const startedAt = performance.now();
  const selected = access.memoryIds.length;
  let counted: number;
  try {
    counted = await store.recordMemoryAccess(access);
  } catch (error) {
    log.error('Failed to record the access to recalled memories', {
      channelId,
      selected,
      durationMs: performance.now() - startedAt,
      error,
    });
    return;
  }
  log.info('Recorded the access to recalled memories', {
    channelId,
    selected,
    counted,
    skipped: selected - counted,
    durationMs: performance.now() - startedAt,
  });
}
