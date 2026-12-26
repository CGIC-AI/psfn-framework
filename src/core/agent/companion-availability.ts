import type {
  CompanionAvailabilitySnapshot,
  CompanionAvailabilityState,
  SubstrateMessage,
} from '../../shared/contracts/runtime.js';
import type { EventBus } from '../../shared/event-bus.js';

export type { CompanionAvailabilitySnapshot, CompanionAvailabilityState } from '../../shared/contracts/runtime.js';

type CompanionAvailabilityProjectionResult = 'applied' | 'unsupported';

/**
 * Life of a row on the protected message queue:
 *
 *   waiting | interrupted -> handling -> reply_begun -> settled
 *   handling | reply_begun -> interrupted   nothing reached the person
 *   reply_begun | interrupted -> abandoned  the reply may have, or no attempts are left
 *   handling | reply_begun -> abandoned     the channel refuses the reply for good
 *
 * A live message enters at `handling`. Settled rows are deleted, abandoned rows
 * are recorded and then deleted. `abandoned` is stored only between the takeover
 * by a new process and the record.
 */
export const QUEUED_MESSAGE_PHASES = [
  'waiting', 'handling', 'reply_begun', 'interrupted', 'abandoned',
] as const;
type QueuedMessagePhase = typeof QUEUED_MESSAGE_PHASES[number];

export interface QueuedCompanionMessage {
  sequence: number;
  enqueuedAtMs: number;
  message: SubstrateMessage;
  phase: QueuedMessagePhase;
  /** How often handling began. Also the fence: a transition by an older attempt has no effect. */
  attempts: number;
  /** When handling first began; null while the message has only waited. */
  firstHandledAtMs: number | null;
}

/** How one attempt at a queued message ended. */
export type QueuedMessageOutcome =
  /** Answered, observed, or the person was told that the reply failed. */
  | 'settled'
  /** Nothing reached the person: try again within the policy. */
  | 'unanswered'
  /** Nothing reached the person, and the channel would refuse it again: never repeat it. */
  | 'refused'
  /** The reply may have reached the person: never repeat it. */
  | 'reply_may_be_delivered'
  /** The gateway was lost before anything was sent: the next process tries again. */
  | 'interrupted'
  /** The gateway was lost while the reply was being sent: the next process records it. */
  | 'interrupted_reply';

export type InterruptedMessageAbandonReason =
  | 'reply_may_be_delivered'
  | 'send_refused'
  | 'too_many_attempts'
  | 'too_old';

/** Bounds on answering a message again after an attempt that did not reach the person. */
export interface InterruptedMessagePolicy {
  maxAttempts: number;
  /** From the first attempt to the start of the process that takes the message over. */
  maxAgeMs: number;
  /** Runs before the row is deleted, so every message given up on is on record. */
  onAbandoned(message: QueuedCompanionMessage, reason: InterruptedMessageAbandonReason): void;
}

/** What decides whether a new message waits behind messages of other channels. */
export interface QueuedMessageOrder {
  /** When protected time last ended. An unhandled row that is older waited for it. */
  protectedUntilMs: number;
  /** Channels whose rows wait for a retry, and hold back only their own channel. */
  heldChannelIds: readonly string[];
}

export interface CompanionAvailabilityStorePort {
  readState(): Promise<CompanionAvailabilitySnapshot>;
  writeState(snapshot: CompanionAvailabilitySnapshot): Promise<void>;
  enqueue(
    message: SubstrateMessage,
    enqueuedAtMs: number,
  ): Promise<'enqueued' | 'duplicate'>;
  /**
   * Whether a new message of the channel has to wait: behind any pending row of
   * its own channel, and behind those of every channel that waited for protected time.
   */
  hasPendingAhead(channelId: string, order: QueuedMessageOrder): Promise<boolean>;
  /** The oldest pending rows, without those of the held channels. */
  listPending(limit: number, heldChannelIds: readonly string[]): Promise<QueuedCompanionMessage[]>;
  /**
   * Takes over what the previous process left: `handling` becomes `interrupted`
   * and `reply_begun` becomes `abandoned`. Both are pending again.
   */
  recoverInterrupted(): Promise<void>;
  /** Stores a live message in its first attempt; null when the message already has a row. */
  acceptHandling(message: SubstrateMessage, acceptedAtMs: number): Promise<QueuedCompanionMessage | null>;
  /** Begins the next attempt of a pending row; null when the row is no longer as it was read. */
  beginHandling(queued: QueuedCompanionMessage, begunAtMs: number): Promise<QueuedCompanionMessage | null>;
  /** One turn answers several messages: the bundle replaces them in the row of `kept`. */
  absorbHandling(
    kept: QueuedCompanionMessage,
    bundle: SubstrateMessage,
    absorbed: readonly QueuedCompanionMessage[],
  ): Promise<boolean>;
  markReplyBegun(queued: QueuedCompanionMessage): Promise<boolean>;
  /** Back to `interrupted`. A row that another process took over is left alone. */
  releaseHandling(queued: QueuedCompanionMessage): Promise<void>;
  /** Deletes a row that is settled or abandoned. */
  remove(queued: QueuedCompanionMessage): Promise<boolean>;
}

export interface CompanionAvailabilityLease {
  release(): Promise<void>;
}

export interface CompanionProtectedMessageQueuePort {
  enqueueIfUnavailable(message: SubstrateMessage): Promise<boolean>;
  /** Keeps a message on record until it is settled, so a restart can still answer it. */
  acceptHandling(message: SubstrateMessage): Promise<QueuedCompanionMessage | null>;
  absorbHandling(
    kept: QueuedCompanionMessage,
    bundle: SubstrateMessage,
    absorbed: readonly QueuedCompanionMessage[],
  ): Promise<void>;
  /** Must complete before the first byte of a reply is sent: a restart never repeats it. */
  markReplyBegun(queued: QueuedCompanionMessage): Promise<void>;
  /** Ends an attempt that `acceptHandling` began. The drain ends the attempts it began itself. */
  finishHandling(queued: QueuedCompanionMessage, outcome: QueuedMessageOutcome): Promise<void>;
  setDeliverer(deliverer: QueuedMessageDeliverer): void;
  waitForDrain(): Promise<void>;
}

/** Handles one queued message. Resolving without an outcome settles it; rejecting leaves it unanswered. */
type QueuedMessageDeliverer = (
  message: QueuedCompanionMessage,
) => Promise<QueuedMessageOutcome | undefined>;

export interface CompanionAvailabilityRuntimeOptions {
  store: CompanionAvailabilityStorePort;
  project(
    snapshot: CompanionAvailabilitySnapshot,
  ): Promise<CompanionAvailabilityProjectionResult>;
  queueReadBatchSize: number;
  /** Owner-backed fixed delay between durable delivery attempts. */
  drainRetryDelayMs: number;
  interrupted: InterruptedMessagePolicy;
  returnContextMaxChars?: number;
  now?: () => number;
  onProjectionDegraded?: (snapshot: CompanionAvailabilitySnapshot) => void;
  onProjectionError?: (error: unknown, snapshot: CompanionAvailabilitySnapshot) => void;
  onDrainError?: (error: unknown, message: QueuedCompanionMessage) => void;
  onDrainRuntimeError?: (error: unknown) => void;
}

function availabilityPriority(state: Exclude<CompanionAvailabilityState, 'available'>): number {
  return state === 'do_not_disturb' ? 2 : 1;
}

/**
 * Companion-local availability authority shared by scheduler lanes and channel
 * ingress. The durable state is deliberately coarse: no activity name, prompt,
 * or private reason crosses this boundary.
 */
export class CompanionAvailabilityRuntime implements CompanionProtectedMessageQueuePort {
  private current: CompanionAvailabilitySnapshot = {
    state: 'available',
    sinceMs: 0,
    revision: 0,
  };
  private readonly activities = new Map<symbol, Exclude<CompanionAvailabilityState, 'available'>>();
  private transitionTail: Promise<void> = Promise.resolve();
  private deliverer?: QueuedMessageDeliverer;
  private drainPromise: Promise<void> = Promise.resolve();
  private drainRetryTimer: NodeJS.Timeout | null = null;
  private initialized = false;
  private stopping = false;
  /** When this process took over the rows of its predecessor; null until that succeeded. */
  private takenOverAtMs: number | null = null;
  /** The drain is on a message, which may come back: newer ones of its channel wait behind it. */
  private drainingChannelId: string | null = null;
  /** Channels with a message that came back, until its retry is due. */
  private readonly channelRetryTimers = new Map<string, NodeJS.Timeout>();
  /** Rows whose way back to `interrupted` is not stored yet. */
  private readonly unreleased = new Map<number, QueuedCompanionMessage>();
  private lastUnavailableSinceMs = 0;

  constructor(private readonly options: CompanionAvailabilityRuntimeOptions) {
    if (!Number.isInteger(options.queueReadBatchSize) || options.queueReadBatchSize < 1) {
      throw new Error('Companion availability queueReadBatchSize must be a positive integer');
    }
    if (!Number.isInteger(options.drainRetryDelayMs) || options.drainRetryDelayMs < 1) {
      throw new Error('Companion availability drainRetryDelayMs must be a positive integer');
    }
    if (options.returnContextMaxChars !== undefined
      && (!Number.isInteger(options.returnContextMaxChars) || options.returnContextMaxChars < 1)) {
      throw new Error('Companion availability returnContextMaxChars must be a positive integer');
    }
  }

  snapshot(): CompanionAvailabilitySnapshot {
    return { ...this.current };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const persisted = await this.options.store.readState();
    if (persisted.state !== 'available') this.lastUnavailableSinceMs = persisted.sinceMs;
    const recovered: CompanionAvailabilitySnapshot = persisted.state === 'available'
      ? persisted
      : {
          state: 'available',
          sinceMs: this.now(),
          revision: persisted.revision + 1,
        };
    this.current = recovered;
    if (persisted.state !== 'available') {
      await this.options.store.writeState(recovered);
    }
    await this.project(recovered);
    this.initialized = true;
    this.scheduleDrain();
  }

  async begin(
    state: Exclude<CompanionAvailabilityState, 'available'>,
  ): Promise<CompanionAvailabilityLease> {
    this.assertInitialized();
    const token = Symbol(state);
    await this.serializeTransition(async () => {
      this.activities.set(token, state);
      const next = this.deriveTransition();
      if (!next) return;
      try {
        await this.options.store.writeState(next);
      } catch (error) {
        this.activities.delete(token);
        // It may be stored and only the answer lost, so the next one has to be newer.
        this.current = { ...this.current, revision: next.revision };
        throw error;
      }
      await this.enter(next);
    });
    let released: Promise<void> | undefined;
    return {
      release: async () => {
        released ??= this.serializeTransition(async () => {
          this.activities.delete(token);
          const next = this.deriveTransition();
          if (!next) return;
          // Not only once it is stored: nobody repeats a write that failed, so every
          // message would wait for a restart. The next change stores what is true then.
          await this.enter(next);
          await this.options.store.writeState(next);
        });
        await released;
      },
    };
  }

  async run<T>(
    state: Exclude<CompanionAvailabilityState, 'available'>,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    const lease = await this.begin(state);
    try {
      return await handler();
    } finally {
      await lease.release();
    }
  }

  async enqueueIfUnavailable(message: SubstrateMessage): Promise<boolean> {
    this.assertInitialized();
    let queued = false;
    await this.serializeTransition(async () => {
      await this.takeOver();
      if (this.current.state === 'available'
        && !this.isChannelBusy(message.channelId)
        && !(await this.options.store.hasPendingAhead(message.channelId, {
          protectedUntilMs: this.current.sinceMs,
          heldChannelIds: this.heldChannelIds(),
        }))) return;
      await this.options.store.enqueue(message, this.now());
      queued = true;
      if (this.current.state === 'available' && !this.drainRetryTimer) this.scheduleDrain();
    });
    return queued;
  }

  async acceptHandling(message: SubstrateMessage): Promise<QueuedCompanionMessage | null> {
    this.assertInitialized();
    let accepted: QueuedCompanionMessage | null = null;
    await this.serializeTransition(async () => {
      await this.takeOver();
      accepted = await this.options.store.acceptHandling(message, this.now());
    });
    return accepted;
  }

  async absorbHandling(
    kept: QueuedCompanionMessage,
    bundle: SubstrateMessage,
    absorbed: readonly QueuedCompanionMessage[],
  ): Promise<void> {
    this.assertHeld(await this.options.store.absorbHandling(kept, bundle, absorbed));
  }

  async markReplyBegun(queued: QueuedCompanionMessage): Promise<void> {
    this.assertHeld(await this.options.store.markReplyBegun(queued));
  }

  async finishHandling(
    queued: QueuedCompanionMessage,
    outcome: QueuedMessageOutcome,
  ): Promise<void> {
    if (outcome === 'settled') {
      this.assertHeld(await this.options.store.remove(queued));
    } else if (outcome === 'reply_may_be_delivered') {
      await this.abandon(queued, outcome);
    } else if (outcome === 'refused') {
      await this.abandon(queued, 'send_refused');
    } else {
      // The gateway does not come back in this process. Another attempt here
      // could only fail, and would use up those of the next process.
      if (outcome !== 'unanswered') this.stopping = true;
      if (outcome === 'interrupted_reply') return;
      this.unreleased.set(queued.sequence, queued);
      // Before the row is pending again, so that the drain cannot take it early.
      this.holdChannelUntilRetry(queued.message.channelId);
      await this.storeReleases();
    }
  }

  setDeliverer(deliverer: QueuedMessageDeliverer): void {
    this.deliverer = deliverer;
    if (this.initialized && this.current.state === 'available') this.scheduleDrain();
  }

  async waitForDrain(): Promise<void> {
    await this.drainPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearDrainRetry();
    this.clearChannelRetries();
    await this.drainPromise;
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error('Companion availability runtime must initialize before use');
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private deriveState(): CompanionAvailabilityState {
    let resolved: Exclude<CompanionAvailabilityState, 'available'> | undefined;
    for (const state of this.activities.values()) {
      if (!resolved || availabilityPriority(state) > availabilityPriority(resolved)) {
        resolved = state;
      }
    }
    return resolved ?? 'available';
  }

  /** The state the activities add up to, or null when it is the current one. */
  private deriveTransition(): CompanionAvailabilitySnapshot | null {
    const state = this.deriveState();
    if (state === this.current.state) return null;
    return { state, sinceMs: this.now(), revision: this.current.revision + 1 };
  }

  private async enter(next: CompanionAvailabilitySnapshot): Promise<void> {
    if (this.current.state === 'available') this.lastUnavailableSinceMs = next.sinceMs;
    this.current = next;
    await this.project(next);
    if (next.state === 'available') {
      this.clearChannelRetries();
      this.scheduleDrain();
    }
  }

  private async project(snapshot: CompanionAvailabilitySnapshot): Promise<void> {
    let result: CompanionAvailabilityProjectionResult;
    try {
      result = await this.options.project(snapshot);
    } catch (error) {
      this.options.onProjectionError?.(error, { ...snapshot });
      return;
    }
    if (result === 'unsupported') this.options.onProjectionDegraded?.({ ...snapshot });
  }

  private async serializeTransition(operation: () => Promise<void>): Promise<void> {
    const current = this.transitionTail.then(operation, operation);
    this.transitionTail = current.catch(() => undefined);
    await current;
  }

  private scheduleDrain(): void {
    if (!this.deliverer || this.stopping) return;
    this.clearDrainRetry();
    const previous = this.drainPromise;
    this.drainPromise = previous.then(() => this.drain()).catch(error => {
      this.options.onDrainRuntimeError?.(error);
      this.scheduleDrainRetry();
    });
  }

  private scheduleDrainRetry(): void {
    if (this.drainRetryTimer
      || this.stopping
      || this.current.state !== 'available') return;
    this.drainRetryTimer = setTimeout(() => {
      this.drainRetryTimer = null;
      this.scheduleDrain();
    }, this.options.drainRetryDelayMs);
    this.drainRetryTimer.unref();
  }

  private clearDrainRetry(): void {
    if (!this.drainRetryTimer) return;
    clearTimeout(this.drainRetryTimer);
    this.drainRetryTimer = null;
  }

  /** New messages do not shorten the delay: they must not use up the attempts. */
  private holdChannelUntilRetry(channelId: string): void {
    if (this.stopping || this.channelRetryTimers.has(channelId)) return;
    const timer = setTimeout(() => {
      this.channelRetryTimers.delete(channelId);
      this.scheduleDrain();
    }, this.options.drainRetryDelayMs);
    timer.unref();
    this.channelRetryTimers.set(channelId, timer);
  }

  private clearChannelRetries(): void {
    for (const timer of this.channelRetryTimers.values()) clearTimeout(timer);
    this.channelRetryTimers.clear();
  }

  private heldChannelIds(): string[] {
    return [...this.channelRetryTimers.keys()];
  }

  /** An older message of the channel is not settled, though its row may not be pending yet. */
  private isChannelBusy(channelId: string): boolean {
    return this.drainingChannelId === channelId
      || this.channelRetryTimers.has(channelId)
      || [...this.unreleased.values()].some(queued => queued.message.channelId === channelId);
  }

  /**
   * Only the process that answers messages takes over those of its predecessor.
   * Runs inside a transition and before any admission, so that a repeat after a
   * failure can never seize a message this process is handling itself.
   */
  private async takeOver(): Promise<void> {
    if (!this.deliverer || this.takenOverAtMs !== null) return;
    const takenOverAtMs = this.now();
    await this.options.store.recoverInterrupted();
    this.takenOverAtMs = takenOverAtMs;
  }

  private async storeReleases(): Promise<void> {
    for (const queued of [...this.unreleased.values()]) {
      await this.options.store.releaseHandling(queued);
      this.unreleased.delete(queued.sequence);
    }
  }

  private async drain(): Promise<void> {
    if (!this.deliverer) return;
    await this.serializeTransition(() => this.takeOver());
    await this.storeReleases();
    const summarizedChannels = new Set<string>();
    while (this.current.state === 'available' && !this.stopping) {
      const pending = await this.options.store.listPending(
        this.options.queueReadBatchSize,
        this.heldChannelIds(),
      );
      // One row per read: while a turn runs, an older message may come back.
      const [queued] = pending;
      if (!queued) return;
      if (this.snapshot().state !== 'available') return;
      const { channelId } = queued.message;
      if (this.channelRetryTimers.has(channelId)) continue;
      const abandonReason = this.abandonReason(queued);
      if (abandonReason) {
        await this.abandon(queued, abandonReason);
        continue;
      }
      const next = this.waitedForProtectedTime(queued) && !summarizedChannels.has(channelId)
        ? this.withReturnContext(queued, pending)
        : queued;
      if (next.message.routing?.protectedTimeReturn) summarizedChannels.add(channelId);
      this.drainingChannelId = channelId;
      try {
        const handling = await this.options.store.beginHandling(next, this.now());
        this.assertHeld(handling !== null);
        if (!handling) return;
        let outcome: QueuedMessageOutcome;
        try {
          outcome = await this.deliverer(handling) ?? 'settled';
        } catch (error) {
          this.options.onDrainError?.(error, handling);
          outcome = 'unanswered';
        }
        await this.finishHandling(handling, outcome);
      } finally {
        this.drainingChannelId = null;
      }
    }
  }

  /**
   * True for a message that was queued before protected time last ended. The
   * others only waited behind an older message of their channel.
   */
  private waitedForProtectedTime(queued: QueuedCompanionMessage): boolean {
    return queued.attempts === 0 && queued.enqueuedAtMs <= this.current.sinceMs;
  }

  private assertHeld(held: boolean): void {
    if (!held) throw new Error('Companion protected message is no longer held by this attempt');
  }

  private async abandon(
    queued: QueuedCompanionMessage,
    reason: InterruptedMessageAbandonReason,
  ): Promise<void> {
    this.options.interrupted.onAbandoned(queued, reason);
    this.assertHeld(await this.options.store.remove(queued));
  }

  private abandonReason(queued: QueuedCompanionMessage): InterruptedMessageAbandonReason | null {
    const { maxAttempts, maxAgeMs } = this.options.interrupted;
    if (queued.phase === 'abandoned') return 'reply_may_be_delivered';
    if (queued.attempts >= maxAttempts) return 'too_many_attempts';
    // Only the time until this process started counts. A wait for the end of
    // protected time does not, and retries within a process are bounded above.
    if (queued.firstHandledAtMs !== null
      && this.takenOverAtMs !== null
      && this.takenOverAtMs - queued.firstHandledAtMs > maxAgeMs) return 'too_old';
    return null;
  }

  private withReturnContext(
    queued: QueuedCompanionMessage,
    pending: readonly QueuedCompanionMessage[],
  ): QueuedCompanionMessage {
    const maxChars = this.options.returnContextMaxChars;
    if (!maxChars) return queued;
    const channelMessages = pending.filter(
      entry => this.waitedForProtectedTime(entry)
        && entry.message.channelId === queued.message.channelId,
    );
    let remainingChars = maxChars;
    const messages = channelMessages.flatMap(entry => {
      if (remainingChars < 1) return [];
      const normalized = entry.message.content.replace(/\s+/g, ' ').trim();
      if (!normalized) return [];
      const excerpt = normalized.slice(0, remainingChars);
      remainingChars -= excerpt.length;
      return [{
        authorName: entry.message.authorName,
        timestampMs: entry.message.timestamp.getTime(),
        excerpt,
      }];
    });
    return {
      ...queued,
      message: {
        ...queued.message,
        routing: {
          ...queued.message.routing,
          protectedTimeReturn: {
            schemaVersion: 1,
            queuedCount: channelMessages.length,
            unavailableSinceMs: this.lastUnavailableSinceMs,
            returnedAtMs: this.now(),
            messages,
          },
        },
      },
    };
  }
}

export function attachToolAvailability(input: {
  eventBus: EventBus;
  runtime: Pick<CompanionAvailabilityRuntime, 'begin'>;
  isLongRunningTool(toolName: string): boolean;
  onError?: (error: unknown) => void;
}): () => Promise<void> {
  // Noted before it is granted: a call that is refused at once ends while its
  // beginning is still being stored.
  const leases = new Map<string, Promise<CompanionAvailabilityLease | null>>();
  const unregisterStart = input.eventBus.on('agent.tool.start', async ({ toolCallId, toolName }) => {
    if (!input.isLongRunningTool(toolName) || leases.has(toolCallId)) return;
    const lease = input.runtime.begin('idle').catch((error: unknown) => {
      input.onError?.(error);
      return null;
    });
    leases.set(toolCallId, lease);
    await lease;
  });
  const unregisterEnd = input.eventBus.on('agent.tool.end', async ({ toolCallId }) => {
    try {
      await (await leases.get(toolCallId))?.release();
    } catch (error) {
      input.onError?.(error);
    } finally {
      leases.delete(toolCallId);
    }
  });
  return async () => {
    unregisterStart();
    unregisterEnd();
    const active = [...leases.values()];
    leases.clear();
    await Promise.all(active.map(async lease => await (await lease)?.release()));
  };
}
