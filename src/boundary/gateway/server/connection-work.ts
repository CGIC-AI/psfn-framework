import {
  GATEWAY_RPC_CONTROL_BYTES,
  GATEWAY_RPC_INBOUND_BYTES,
  GATEWAY_RPC_INBOUND_FRAMES,
  GATEWAY_RPC_OUTBOUND_FRAMES,
  GATEWAY_RPC_REQUEST_CONCURRENCY,
  GATEWAY_RPC_WORK_TIMEOUT_MS,
} from '../transport-flow-limits.js';
import { withGatewayRpcWorkLifetime } from '../rpc-work-lifetime.js';
import type { GatewayRpcWorkBudget } from './work-budget.js';

/**
 * What one connection may have admitted of each kind, and how many of them run
 * at once. Only requests take long. Of the others a peer that was busy for a
 * moment sends all at once, and as many as it may send at all: too many cost it
 * the connection, and an agent ends with that.
 */
const LIMITS = {
  request: {
    frames: GATEWAY_RPC_INBOUND_FRAMES,
    bytes: GATEWAY_RPC_INBOUND_BYTES,
    workers: GATEWAY_RPC_REQUEST_CONCURRENCY,
  },
  // Cancellations, and the replies to reverse RPC, which may be what a busy
  // handler waits for.
  control: { frames: GATEWAY_RPC_OUTBOUND_FRAMES, bytes: GATEWAY_RPC_CONTROL_BYTES, workers: 1 },
  // Short news that nobody answers, such as the pieces of a reply. Each is
  // handled as it comes, never behind four slow requests.
  notice: {
    frames: GATEWAY_RPC_OUTBOUND_FRAMES,
    bytes: GATEWAY_RPC_CONTROL_BYTES,
    workers: GATEWAY_RPC_OUTBOUND_FRAMES,
  },
};

type GatewayWorkKind = keyof typeof LIMITS;

const CONTROLS: ReadonlySet<unknown> = new Set(['llm.cancel', 'mcp.cancel', 'fs.cancel']);
const NOTICES: ReadonlySet<unknown> = new Set(['api.stream.delta', 'companion.event.publish']);

/** The kind of a frame that is no reply to reverse RPC. */
export function workKind(frame: Record<string, unknown>): GatewayWorkKind {
  if (CONTROLS.has(frame.method)) return 'control';
  // With an id it asks for an answer, and waits for its turn as every request does.
  return NOTICES.has(frame.method) && !Object.hasOwn(frame, 'id') ? 'notice' : 'request';
}

interface PendingFrame {
  message: unknown;
  bytes: number;
  kind: GatewayWorkKind;
  release: () => void;
}

/** One owner for all admitted parsed frames, workers, deadlines and health leases. */
export class GatewayConnectionWork {
  private readonly queue: PendingFrame[] = [];
  private readonly active = new Map<PendingFrame, () => void>();
  private readonly held = {
    request: { frames: 0, bytes: 0, running: 0 },
    control: { frames: 0, bytes: 0, running: 0 },
    notice: { frames: 0, bytes: 0, running: 0 },
  };
  private closed = false;
  private pendingPump: NodeJS.Immediate | undefined;

  constructor(
    private readonly budget: GatewayRpcWorkBudget,
    private readonly dispatch: (message: unknown) => Promise<void>,
    private readonly beginHealthcheck: () => () => void,
    private readonly fail: () => void,
  ) {}

  accept(message: unknown, bytes: number, kind: GatewayWorkKind): void {
    if (this.closed) return;
    const held = this.held[kind];
    if (held.frames >= LIMITS[kind].frames || bytes > LIMITS[kind].bytes - held.bytes) {
      this.reject();
      return;
    }
    const release = this.budget.reserve(bytes, kind === 'request');
    if (!release) {
      this.reject();
      return;
    }
    held.bytes += bytes;
    held.frames++;
    this.queue.push({ message, bytes, kind, release });
    this.pump();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearImmediate(this.pendingPump);
    this.pendingPump = undefined;
    for (const frame of this.queue) this.releaseRetained(frame);
    this.queue.length = 0;
    // Stop timers/health leases immediately. Actual handler charges remain until
    // settlement: a peer cannot free orphan work by disconnecting and retrying.
    for (const stop of this.active.values()) stop();
  }

  private reject(): void {
    if (this.closed) return;
    this.close();
    this.fail();
  }

  private pump(): void {
    while (!this.closed) {
      const index = this.queue.findIndex(({ kind }) => this.held[kind].running < LIMITS[kind].workers);
      if (index < 0) return;
      const frame = this.queue.splice(index, 1)[0]!;
      this.held[frame.kind].running++;
      const releaseHealth = this.beginHealthcheck();
      const timer = setTimeout(() => this.reject(), GATEWAY_RPC_WORK_TIMEOUT_MS);
      timer.unref();
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        releaseHealth();
      };
      this.active.set(frame, stop);
      const message = frame.message;
      frame.message = undefined;
      void withGatewayRpcWorkLifetime(() => this.dispatch(message)).then(() => this.finish(frame), () => {
        this.finish(frame);
        this.reject();
      });
    }
  }

  private releaseRetained(frame: PendingFrame): void {
    frame.release();
    this.held[frame.kind].bytes -= frame.bytes;
    this.held[frame.kind].frames--;
  }

  private finish(frame: PendingFrame): void {
    const stop = this.active.get(frame);
    if (!stop) return;
    stop();
    this.active.delete(frame);
    this.releaseRetained(frame);
    this.held[frame.kind].running--;
    if (this.closed) return;
    // Yield between batches even when every handler settles immediately.
    if (!this.pendingPump) this.pendingPump = setImmediate(() => {
      this.pendingPump = undefined;
      this.pump();
    });
  }
}
