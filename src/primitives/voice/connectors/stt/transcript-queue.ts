import type { SttTranscriptChunk } from './types.js';

export type TranscriptQueueOverflowPolicy = 'drop_oldest' | 'drop_newest' | 'fail';

interface TranscriptQueueMetrics {
  enqueued: number;
  dequeued: number;
  dropped: number;
  highWatermark: number;
}

export class TranscriptQueue implements AsyncIterable<SttTranscriptChunk> {
  private readonly values: SttTranscriptChunk[] = [];
  private readonly maxEntries: number;
  private readonly overflowPolicy: TranscriptQueueOverflowPolicy;
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<SttTranscriptChunk>) => void;
    reject: (error: Error) => void;
  }> = [];
  private readonly metrics: TranscriptQueueMetrics = {
    enqueued: 0,
    dequeued: 0,
    dropped: 0,
    highWatermark: 0,
  };
  private closed = false;
  private error: Error | null = null;

  constructor(
    maxEntries: number,
    overflowPolicy: TranscriptQueueOverflowPolicy,
  ) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.overflowPolicy = overflowPolicy;
  }

  push(value: SttTranscriptChunk): void {
    if (this.closed || this.error) return;

    const waiter = this.waiters.shift();
    if (waiter) {
      this.metrics.enqueued += 1;
      this.metrics.dequeued += 1;
      waiter.resolve({ value, done: false });
      return;
    }

    if (this.values.length >= this.maxEntries) {
      this.metrics.dropped += 1;

      if (this.overflowPolicy === 'fail') {
        this.fail(new Error(`STT transcript queue overflow (${this.maxEntries})`));
        return;
      }

      if (this.overflowPolicy === 'drop_newest') {
        return;
      }

      this.values.shift();
    }

    this.values.push(value);
    this.metrics.enqueued += 1;
    this.metrics.highWatermark = Math.max(this.metrics.highWatermark, this.values.length);
  }

  close(): void {
    if (this.closed || this.error) return;
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(error: Error): void {
    if (this.closed || this.error) return;
    this.error = error;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  snapshot(): TranscriptQueueMetrics {
    return {
      ...this.metrics,
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<SttTranscriptChunk> {
    return {
      next: async (): Promise<IteratorResult<SttTranscriptChunk>> => {
        if (this.values.length > 0) {
          this.metrics.dequeued += 1;
          return {
            value: this.values.shift()!,
            done: false,
          };
        }

        if (this.error) {
          throw this.error;
        }

        if (this.closed) {
          return {
            value: undefined,
            done: true,
          };
        }

        return new Promise<IteratorResult<SttTranscriptChunk>>((resolve, reject) => {
          this.waiters.push({
            resolve,
            reject,
          });
        });
      },
    };
  }
}
