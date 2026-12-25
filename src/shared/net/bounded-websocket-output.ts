import { WebSocket, type RawData } from 'ws';

export const WEBSOCKET_WIRE_OVERHEAD_BYTES = 14;
// `ws` owns peer/protocol close replies internally. RFC 6455 permits one close
// frame with at most 125 payload bytes; reserve the conservative masked header
// projection so it remains inside the connection's documented hard total.
export const WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES = 125 + WEBSOCKET_WIRE_OVERHEAD_BYTES;
// Two maximum application frames plus conservative masked-frame headers.
export const WEBSOCKET_MAX_PENDING_BYTES = 2_097_180;
export const WEBSOCKET_OUTPUT_HARD_LIMIT_BYTES =
  WEBSOCKET_MAX_PENDING_BYTES + WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES;
export const WEBSOCKET_OUTPUT_LIMITS = Object.freeze({
  maxFrameBytes: 1_048_576,
  maxPendingFrames: 64,
  maxPendingBytes: WEBSOCKET_MAX_PENDING_BYTES,
  writeTimeoutMs: 5_000,
  maxConnections: 128,
  maxPayloadBytes: 1_048_576,
});

export interface WebSocketOutputLimits {
  readonly maxFrameBytes: number;
  readonly maxPendingFrames: number;
  readonly maxPendingBytes: number;
  readonly writeTimeoutMs: number;
}

export function normalizeWebSocketCloseCode(code: number, fallback = 1_000): number {
  return ((code >= 1_000 && code <= 1_014
    && code !== 1_004 && code !== 1_005 && code !== 1_006)
    || (code >= 3_000 && code <= 4_999))
    ? code
    : fallback;
}

function dataBytes(data: RawData | string): number {
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  return data.byteLength;
}

/**
 * Owns every application and explicit protocol write for one `ws` connection.
 *
 * `ws` cannot interpose its automatic reply to a peer close or protocol error.
 * That reply is limited by RFC 6455 to one control frame and is accounted by
 * `WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES` outside `maxPendingBytes`. Thus the
 * hard output projection is `maxPendingBytes +` that fixed reserve.
 */
export class BoundedWebSocketOutput {
  private pendingFrames = 0;
  private pendingBytes = 0;
  private fragmentedBytes = 0;
  private terminal = false;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly socket: WebSocket,
    private readonly limits: WebSocketOutputLimits = WEBSOCKET_OUTPUT_LIMITS,
    private readonly onFailure: (reason: string) => void = () => undefined,
  ) {}

  send(data: RawData | string, options?: {
    binary?: boolean;
    compress?: boolean;
    fin?: boolean;
    mask?: boolean;
  }, settled?: () => void): boolean {
    const payloadBytes = dataBytes(data);
    const messageBytes = this.fragmentedBytes + payloadBytes;
    if (messageBytes > this.limits.maxFrameBytes) {
      this.fail('websocket output pressure exceeded');
      settled?.();
      return false;
    }
    const accepted = this.write(payloadBytes + WEBSOCKET_WIRE_OVERHEAD_BYTES, done => {
      this.socket.send(data, options ?? {}, done);
    }, settled);
    if (accepted) this.fragmentedBytes = options?.fin === false ? messageBytes : 0;
    return accepted;
  }

  ping(data = Buffer.alloc(0)): boolean {
    return this.write(data.byteLength + WEBSOCKET_WIRE_OVERHEAD_BYTES, done => {
      this.socket.ping(data, undefined, done);
    });
  }

  pong(data: Buffer): boolean {
    return this.write(data.byteLength + WEBSOCKET_WIRE_OVERHEAD_BYTES, done => {
      this.socket.pong(data, undefined, done);
    });
  }

  close(code: number, reason: string): void {
    if (this.terminal) return;
    const bytes = 2 + Buffer.byteLength(reason) + WEBSOCKET_WIRE_OVERHEAD_BYTES;
    if (this.socket.readyState === WebSocket.OPEN
      && (this.pendingFrames >= this.limits.maxPendingFrames
        || bytes > this.limits.maxPendingBytes - Math.max(this.pendingBytes, this.socket.bufferedAmount))) {
      this.fail('websocket output pressure exceeded');
      return;
    }
    this.terminal = true;
    this.clearTimers();
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.pendingFrames += 1;
      this.pendingBytes += bytes;
      try {
        this.socket.close(code, reason);
      } catch {
        try { this.onFailure('websocket close output failed'); }
        catch { /* A consumer cleanup failure cannot prevent transport teardown. */ }
        try { this.socket.terminate(); }
        catch { /* This owner remains terminal even when teardown itself fails. */ }
        return;
      }
      if (Number(this.socket.readyState) === WebSocket.CLOSED) return;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        try {
          if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
        } catch {
          // The owner remains terminal even when a broken socket cannot terminate.
        }
      }, this.limits.writeTimeoutMs);
      timer.unref();
      this.timers.add(timer);
    }
  }

  closed(): void {
    this.terminal = true;
    this.pendingFrames = 0;
    this.pendingBytes = 0;
    this.fragmentedBytes = 0;
    this.clearTimers();
  }

  /** `onSettled` runs once: when the frame has left, or when it never will. */
  private write(
    bytes: number,
    operation: (done: (error?: Error) => void) => void,
    onSettled?: () => void,
  ): boolean {
    const payloadBytes = bytes - WEBSOCKET_WIRE_OVERHEAD_BYTES;
    if (this.terminal || this.socket.readyState !== WebSocket.OPEN
      || payloadBytes > this.limits.maxFrameBytes
      || this.pendingFrames >= this.limits.maxPendingFrames
      || bytes > this.limits.maxPendingBytes - Math.max(this.pendingBytes, this.socket.bufferedAmount)) {
      this.fail('websocket output pressure exceeded');
      onSettled?.();
      return false;
    }
    this.pendingFrames += 1;
    this.pendingBytes += bytes;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      this.timers.delete(timer);
      this.fail('websocket output deadline exceeded');
      onSettled?.();
    }, this.limits.writeTimeoutMs);
    timer.unref();
    this.timers.add(timer);
    const done = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.timers.delete(timer);
      this.pendingFrames -= 1;
      this.pendingBytes -= bytes;
      if (error) this.fail('websocket output write failed');
      onSettled?.();
    };
    try {
      operation(done);
      return !this.terminal;
    } catch {
      done(new Error('websocket output write failed'));
      return false;
    }
  }

  private fail(reason: string): void {
    if (this.terminal) return;
    this.terminal = true;
    this.clearTimers();
    try { this.onFailure(reason); }
    catch { /* A consumer cleanup failure cannot prevent transport teardown. */ }
    try {
      if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
    } catch {
      // This owner remains terminal even if a broken socket cannot be torn down.
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
