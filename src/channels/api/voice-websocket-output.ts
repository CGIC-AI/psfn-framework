import type { VoiceWireTransportData } from '../../primitives/voice/transports/websocket/types.js';

interface ApiVoiceOutputSocket {
  readonly bufferedAmount: number;
  send(
    data: VoiceWireTransportData,
    options: { binary: boolean },
    callback: (error?: Error) => void,
  ): void;
  pong(data: Buffer, mask: boolean, callback: (error?: Error) => void): void;
  close(code?: number, reason?: string | Buffer): void;
  terminate(): void;
}

export interface ApiVoiceOutputLimits {
  maxFrameBytes: number;
  maxBufferedBytes: number;
  maxPendingWrites: number;
  outputTimeoutMs: number;
}

/**
 * Socket-lifetime output ownership for API voice data and RFC control frames.
 * Reservations live until ws reports native completion; caller cancellation
 * cannot release memory that the transport still retains.
 */
export class ApiVoiceSocketOutput {
  private readonly writes = new Map<() => void, NodeJS.Timeout>();
  private pendingBytes = 0;
  private stopped = false;
  private closing = false;
  private closeTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly socket: ApiVoiceOutputSocket,
    private readonly limits: ApiVoiceOutputLimits,
    private readonly onFailure: (error: Error) => void,
  ) {}

  send(data: VoiceWireTransportData): void {
    this.write(data, callback => this.socket.send(
      data,
      { binary: typeof data !== 'string' },
      callback,
    ));
  }

  pong(data: Buffer): void {
    this.write(data, callback => this.socket.pong(data, false, callback));
  }

  close(code?: number, reason?: string | Buffer): void {
    if (this.stopped || this.closing) return;
    const payloadBytes = code === undefined ? 0 : 2 + Buffer.byteLength(reason ?? '');
    if (!this.canReserve(payloadBytes)) {
      this.fail(new Error('API voice output buffer exceeded'));
      return;
    }
    this.closing = true;
    try {
      this.socket.close(code, reason);
      this.closeTimer = setTimeout(() => {
        try {
          this.socket.terminate();
        } catch {
          // Terminal close ownership is already fenced by `closing`.
        }
      }, this.limits.outputTimeoutMs);
      this.closeTimer.unref();
    } catch {
      this.fail(new Error('API voice output close failed'));
    }
  }

  closed(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    for (const release of [...this.writes.keys()]) release();
    this.pendingBytes = 0;
  }

  private write(
    data: VoiceWireTransportData,
    write: (callback: (error?: Error) => void) => void,
  ): void {
    if (this.stopped || this.closing) return;
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (!this.canReserve(bytes)) {
      this.fail(new Error('API voice output buffer exceeded'));
      return;
    }

    this.pendingBytes += bytes;
    let settled = false;
    const release = (): void => {
      if (settled) return;
      settled = true;
      const timer = this.writes.get(release);
      if (timer) clearTimeout(timer);
      this.writes.delete(release);
      this.pendingBytes -= bytes;
    };
    const timer = setTimeout(() => {
      this.fail(new Error('API voice output timed out'));
    }, this.limits.outputTimeoutMs);
    timer.unref();
    this.writes.set(release, timer);

    try {
      write((error) => {
        if (settled) return;
        if (error) {
          this.fail(new Error('API voice output send failed'));
          return;
        }
        release();
      });
    } catch {
      release();
      this.fail(new Error('API voice output send failed'));
    }
  }

  private canReserve(payloadBytes: number): boolean {
    if (payloadBytes > this.limits.maxFrameBytes || this.writes.size >= this.limits.maxPendingWrites) {
      return false;
    }
    const retainedBytes = Math.max(this.pendingBytes, this.socket.bufferedAmount);
    // API voice is a server socket: payloads are unmasked and carry a 2/4/10
    // byte RFC 6455 header in the native transport queue.
    const wireBytes = payloadBytes + (payloadBytes < 126 ? 2 : payloadBytes <= 65_535 ? 4 : 10);
    return retainedBytes + payloadBytes <= this.limits.maxBufferedBytes
      && this.socket.bufferedAmount + wireBytes <= this.limits.maxBufferedBytes;
  }

  private fail(error: Error): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    for (const release of [...this.writes.keys()]) release();
    this.pendingBytes = 0;
    try {
      this.socket.terminate();
    } finally {
      try {
        this.onFailure(error);
      } catch {
        // Output failure ownership must not escape a transport callback.
      }
    }
  }
}
