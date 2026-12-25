import type { SubstrateAgentAbortResult } from '../../core/agent/substrate-agent.js';
import type { TurnCallOffReason } from '../../shared/contracts/channel-prompt-port.js';

export interface ActiveApiTurnRequest {
  readonly channelId: string;
  cancel(reason: TurnCallOffReason): SubstrateAgentAbortResult;
}

/** Owns first-wins cancellation state while an API turn moves from queue to agent. */
export class QueuedApiTurnCancellation implements ActiveApiTurnRequest {
  private readonly controller = new AbortController();
  private phase: 'queued' | 'active' = 'queued';
  private reason: TurnCallOffReason | null = null;

  constructor(
    private resolvedChannelId: string,
    private readonly abortActiveTurn: (channelId: string) => SubstrateAgentAbortResult,
  ) {}

  get channelId(): string {
    return this.resolvedChannelId;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get cancellationReason(): TurnCallOffReason | null {
    return this.reason;
  }

  setChannelId(channelId: string): void {
    this.resolvedChannelId = channelId;
  }

  markActive(): void {
    this.phase = 'active';
  }

  claimTimeout(): boolean {
    if (this.reason !== null) return false;
    this.reason = 'timeout';
    return true;
  }

  cancel(reason: TurnCallOffReason): SubstrateAgentAbortResult {
    if (this.controller.signal.aborted) return { status: 'already_aborted' };
    this.reason ??= reason;
    this.controller.abort(this.reason);
    if (this.phase === 'queued') return { status: 'signaled' };
    return this.abortActiveTurn(this.resolvedChannelId);
  }
}
