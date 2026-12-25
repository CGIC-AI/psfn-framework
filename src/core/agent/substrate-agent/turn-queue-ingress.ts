import type {
  Agent,
  AgentEvent,
  AgentMessage,
} from '../../../boundary/pi-agent/index.js';
import type { SubstrateMessage } from '../../../shared/contracts/runtime.js';
import { isInternalWhisperMessage } from '../messages.js';
import type { TurnRunOwnerAttribution } from './turn-run-reservation.js';

interface TurnQueueIngressCoordinatorOptions {
  agent: Agent;
  resolveOwner: () => TurnRunOwnerAttribution | null;
  runFreshOrdinary: (message: SubstrateMessage) => Promise<void>;
}

/**
 * A claimed position in the fresh-ordinary FIFO chain. The slot is reserved
 * synchronously at ingress arrival, before author resolution, so ordering
 * follows arrival order rather than the race between concurrent author lookups.
 * The caller MUST settle the slot exactly once: `run` executes the fresh turn
 * in this position (and settles), while `dispose` releases the position when
 * the input joined an active run or was deferred instead.
 */
export interface FreshOrdinaryTurnSlot {
  run(message: SubstrateMessage): Promise<void>;
  dispose(): void;
}

interface WaitingMessage {
  message: AgentMessage;
  /** The conversation it belongs to. Only a run of that one may read it. */
  channelId: string;
}

/**
 * Owns the boundary between attributed Substrate ingress and Pi's raw queues.
 * Those know no conversations and every turn shares them, so a message is in
 * there only while a run of its own conversation has the agent (psfn-framework-o5wf5).
 */
export class TurnQueueIngressCoordinator {
  private activePiQueueOwner: TurnRunOwnerAttribution | null = null;
  private waiting: WaitingMessage[] = [];
  /** Private notes that the runs of a turn have read, by the id of the turn. */
  private readonly readNotes = new Map<string, AgentMessage[]>();
  private freshOrdinaryIngressTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: TurnQueueIngressCoordinatorOptions) {}

  observeAgentEvent(event: AgentEvent): void {
    if (event.type === 'agent_start') {
      this.activePiQueueOwner = this.options.resolveOwner();
      return;
    }
    if (event.type === 'message_start') {
      const turn = this.activePiQueueOwner?.sourceId;
      if (turn !== undefined && isInternalWhisperMessage(event.message)) {
        this.readNotes.set(turn, [...this.readNotes.get(turn) ?? [], event.message]);
      }
      return;
    }
    if (event.type === 'agent_end') {
      this.activePiQueueOwner = null;
    }
  }

  canQueueIntoActiveOrdinaryRun(): boolean {
    return this.activePiQueueOwner !== null
      && this.activePiQueueOwner.kind !== 'candidate-turn';
  }

  /** Hold a private whisper for the next ordinary run of its own conversation. */
  deferInternalFollowUp(message: AgentMessage, channelId: string): void {
    this.waiting.push({ message, channelId });
  }

  /** The conversation has the agent now, so what waits for it may go into the queue. */
  beginRun(channelId: string): void {
    if (this.options.resolveOwner()?.kind === 'candidate-turn') return;
    const due = this.waiting.filter(entry => entry.channelId === channelId);
    this.waiting = this.waiting.filter(entry => entry.channelId !== channelId);
    for (const { message } of due) this.options.agent.followUp(message);
  }

  /** What a run of this conversation has not read waits for the next one. */
  endRun(channelId: string, unread: readonly AgentMessage[]): void {
    this.waiting.push(...unread.map(message => ({ message, channelId })));
  }

  /** Nobody gets an answer from this turn, so the notes it has read wait again. */
  returnNotes(turn: string, channelId: string): void {
    const notes = this.readNotes.get(turn) ?? [];
    this.waiting.unshift(...notes.map(message => ({ message, channelId })));
    this.settleTurn(turn);
  }

  settleTurn(turn: string): void {
    this.readNotes.delete(turn);
  }

  /**
   * Claim the next fresh-ordinary FIFO position synchronously. Callers reserve
   * the slot before resolving author context so arrival order — not author
   * lookup latency — determines which fresh turn runs first.
   */
  reserveFreshOrdinarySlot(): FreshOrdinaryTurnSlot {
    const predecessor = this.freshOrdinaryIngressTail;
    let release!: () => void;
    this.freshOrdinaryIngressTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      release();
    };
    return {
      run: async (message: SubstrateMessage): Promise<void> => {
        try {
          await predecessor;
          await this.options.runFreshOrdinary(message);
        } finally {
          settle();
        }
      },
      dispose: settle,
    };
  }

  assertCandidateQueueEmpty(): void {
    if (!this.options.agent.hasQueuedMessages()) return;
    throw new Error(
      'Trusted ICP candidate turn refused while ordinary Agent queue ingress remains pending',
    );
  }
}
