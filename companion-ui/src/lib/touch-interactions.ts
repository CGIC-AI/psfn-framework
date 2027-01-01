import {
  COMPANION_TOUCH_LIMITS,
  type CompanionTouch as TouchInteraction,
  type CompanionTouches as TouchInteractions,
} from '../../../src/shared/contracts/companion-relay.js';

export type {
  CompanionTouch as TouchInteraction,
  CompanionTouches as TouchInteractions,
  CompanionTouchRegion as TouchRegion,
  CompanionTouchStimulusKind as TouchStimulusKind,
} from '../../../src/shared/contracts/companion-relay.js';

export type TouchInteractionInput = Omit<TouchInteraction, 'count'>;

export interface TouchInteractionCoalescerOptions {
  emit: (interactions: TouchInteractions) => void;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  quietMs?: number;
}

const DEFAULT_QUIET_MS = 3_000;

/**
 * Coalesces repeated instances of one typed affection gesture. Another kind or
 * region begins a new group, and the groups go out together once she is left
 * alone: one by one, each would interrupt her answer to the one before.
 */
export class TouchInteractionCoalescer {
  private readonly emit: (interactions: TouchInteractions) => void;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private readonly quietMs: number;
  private timer: unknown;
  private count = 0;
  private startedAt = 0;
  private lastInteractionAt = 0;
  private longestGestureMs = 0;
  private touching = false;
  /** What came before the group that is open now. */
  private earlier: TouchInteraction[] = [];
  private active: Pick<TouchInteraction, 'kind' | 'region'> | null = null;

  constructor(options: TouchInteractionCoalescerOptions) {
    this.emit = options.emit;
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs));
    this.cancel = options.cancel ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  }

  record(interaction: TouchInteractionInput): void {
    if (this.active
      && (this.active.kind !== interaction.kind || this.active.region !== interaction.region)) {
      this.close();
      if (this.earlier.length === COMPANION_TOUCH_LIMITS.inOneMessage) this.flush();
    }

    const interactionAt = this.now();
    if (this.count === 0) {
      // It is told when it is over, and counts from the moment the finger came down.
      this.startedAt = interactionAt - interaction.durationMs;
      this.active = { kind: interaction.kind, region: interaction.region };
    }
    this.lastInteractionAt = interactionAt;
    this.longestGestureMs = Math.max(this.longestGestureMs, interaction.durationMs);
    this.count = Math.min(this.count + 1, COMPANION_TOUCH_LIMITS.count);
    this.waitForQuiet();
  }

  /** While a finger is on her nothing is over yet: what it does next may belong to the same touch. */
  setTouching(touching: boolean): void {
    this.touching = touching;
    this.waitForQuiet();
  }

  destroy(): void {
    this.clearTimer();
    this.reset();
  }

  private waitForQuiet(): void {
    this.clearTimer();
    if (this.count > 0 && !this.touching) this.timer = this.schedule(() => this.flush(), this.quietMs);
  }

  private flush(): void {
    this.clearTimer();
    this.close();
    const [first, ...next] = this.earlier;
    this.reset();
    if (first) this.emit(next.length ? { ...first, next } : first);
  }

  private close(): void {
    if (this.count === 0 || !this.active) return;
    this.earlier.push({
      ...this.active,
      count: this.count,
      durationMs: Math.min(
        Math.max(this.lastInteractionAt - this.startedAt, this.longestGestureMs, 0),
        COMPANION_TOUCH_LIMITS.durationMs,
      ),
    });
    this.count = 0;
    this.longestGestureMs = 0;
    this.active = null;
  }

  private reset(): void {
    this.count = 0;
    this.longestGestureMs = 0;
    this.active = null;
    this.earlier = [];
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.cancel(this.timer);
    this.timer = undefined;
  }
}

/** Retained mini-sprite adapter for the original headpat-only button. */
export class HeadpatCoalescer extends TouchInteractionCoalescer {
  tap(): void {
    this.record({ kind: 'headpat', region: 'head', durationMs: 0 });
  }
}
