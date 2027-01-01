import { randomUUID } from 'node:crypto';
import {
  EMBODIMENT_HOLD_MS,
  parseEmbodimentAction,
  type EmbodimentActionPayload,
} from '../../shared/contracts/embodiment-action.js';
import { holdFor } from '../../shared/contracts/embodiment-hold.js';
import type { EventBus, EventMap } from '../../shared/event-bus.js';
import { DEFAULT_EMOTION_TELEMETRY_STALE_AFTER_MS } from '../emotion/telemetry-validation.js';
import { isExperientialSelfDirectedSessionId, isInternalSessionId } from '../session/session-id.js';
import {
  AT_REST,
  expressionOfFeeling,
  type EmotionReading,
  type FeltExpression,
} from './felt-expression.js';

/** How long an automatic posture lasts, and how long she waits before the next automatic change. */
const AUTOMATIC_HOLD_MS = 12_000;
/** A feeling this strong takes her whole body, not only her face. */
const STRONG_FEELING = 0.8;
/** The same expression counts as changed from this step in its intensity. */
const VISIBLE_STEP = 0.2;

export const CHOSEN_HOLD_MS = 6_000;
export const CHOSEN_INTENSITY = 0.7;
/** Enough for a lively conversation. A loop runs into it at once. */
const MOVES_PER_WINDOW = 6;
const MOVE_WINDOW_MS = 30_000;

/** What she asks of her body. What she leaves out stays as it is, also the end of a hold. */
export interface EmbodimentChoice extends Partial<
  Omit<EmbodimentActionPayload, 'id' | 'provenance' | 'timestamp' | 'holdMs' | 'keepMs'>
> {
  /** The whole time, also when it is longer than an event can say with `holdMs`. */
  holdMs?: number;
  /** Her avatar says that this motion goes on until the hold ends. */
  motionLoops?: boolean;
}

/** What lasts until the hold ends. A gesture, the posture of a mood, a twitch and a motion that does not loop are over before. */
type Held = Pick<
  EmbodimentActionPayload,
  'expression' | 'intensity' | 'gaze' | 'pose' | 'ears' | 'tail' | 'eyes' | 'blush' | 'motion'
>;

/**
 * Shards, subagents and maintenance run on her bus too, but their turns are
 * work, not how she feels. Her free time and her reflections are her own.
 */
function isHerOwnTime(channelId: string | undefined): boolean {
  return channelId === undefined
    || !isInternalSessionId(channelId)
    || isExperientialSelfDirectedSessionId(channelId);
}

/**
 * Her one body. It wears the expression of how she feels, and does what she
 * chooses on top of that. Every movement is one `agent.embodiment.action`
 * event; `EmbodimentActionPayload` says how a screen reads it.
 */
export class CompanionBody {
  private reading: EmotionReading | null = null;
  private readAt = 0;
  /** The expression she returns to: the last automatic one. Null before the first. */
  private resting: FeltExpression | null = null;
  private restedAt = -Infinity;
  private held: Held | null = null;
  /** The whole time of her hold. */
  private heldMs = 0;
  private heldUntil = -Infinity;
  private movedAt: number[] = [];
  private nextLook: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly eventBus: EventBus) {
    eventBus.on('agent.emotion.snapshot', (snapshot) => { this.feel(snapshot); });
  }

  /**
   * Shows her choice at once, or says how long she has to wait after moving too often. `holds` is false when only the
   * picture behind her has changed: that lasts by itself, and her face goes on following her feelings.
   */
  move(choice: EmbodimentChoice): { shown: EmbodimentActionPayload; holds: boolean } | { waitMs: number } {
    const now = Date.now();
    this.movedAt = this.movedAt.filter(at => now - at < MOVE_WINDOW_MS);
    const [first] = this.movedAt;
    if (first !== undefined && this.movedAt.length >= MOVES_PER_WINDOW) {
      return { waitMs: first + MOVE_WINDOW_MS - now };
    }
    const { holdMs, motionLoops = false, backdrop, light, ...movement } = choice;
    const held = now < this.heldUntil ? this.held : null;
    const moves = Object.keys(movement).length > 0;
    const holds = moves || holdMs !== undefined || held !== null;
    const present = held ?? this.resting ?? AT_REST;
    const kept: Partial<Held> = { ...held };
    // A motion that loops covers her whole body, so a new pose would not show under it.
    if (movement.pose) delete kept.motion;
    const wholeMs = holdMs ?? Math.max(
      // Never more than the whole of it, also when the clock was set back in the meantime.
      held ? Math.min(this.heldMs, this.heldUntil - now) : 0,
      moves ? CHOSEN_HOLD_MS : EMBODIMENT_HOLD_MS.shortest,
    );
    const shown = this.show({
      ...kept,
      ...movement,
      backdrop,
      light,
      provenance: 'chosen',
      expression: movement.expression ?? present.expression,
      intensity: movement.intensity ?? (movement.expression ? CHOSEN_INTENSITY : present.intensity),
      ...holdFor(wholeMs),
    });
    this.movedAt.push(now);
    if (holds) {
      const { expression, intensity, gaze, pose, ears, tail, eyes, blush, motion } = shown;
      this.held = {
        expression, intensity, gaze, tail, eyes, blush,
        pose: pose === 'mood' ? undefined : pose,
        ears: ears === 'twitch' ? undefined : ears,
        motion: movement.motion === undefined || motionLoops ? motion : undefined,
      };
      this.heldMs = wholeMs;
      this.heldUntil = now + wholeMs;
      this.follow();
    }
    return { shown, holds };
  }

  /**
   * Ends what she holds: her body shows what she feels again. Screens learn it from an automatic event, which ends
   * a hold also on one that is older than this method. Null if she holds nothing.
   */
  release(): EmbodimentActionPayload | null {
    const now = Date.now();
    if (now >= this.heldUntil) return null;
    this.heldUntil = now;
    const shown = this.rest(this.feltNow(now), now);
    this.follow();
    return shown;
  }

  private feel({ vad, discrete, confidence, channelId }: EventMap['agent.emotion.snapshot']): void {
    // Zero confidence is no reading at all, not a neutral one.
    if (confidence === 0 || !isHerOwnTime(channelId)) return;
    this.reading = { vad, discrete, confidence };
    this.readAt = Date.now();
    this.follow();
  }

  /** Lets her face follow her feeling, unless she holds it herself or it has only just changed. */
  private follow(): void {
    clearTimeout(this.nextLook);
    const now = Date.now();
    const felt = this.feltNow(now);
    // Her face changes at the end of a hold in any case, so then it need not wait for the latest feeling.
    const freeAt = this.heldUntil > this.restedAt ? this.heldUntil : this.restedAt + AUTOMATIC_HOLD_MS;
    if (now < freeAt) {
      this.lookAgainAt(freeAt);
      return;
    }
    if (this.reading) this.lookAgainAt(this.readAt + DEFAULT_EMOTION_TELEMETRY_STALE_AFTER_MS);
    else if (!this.resting) return;

    if (
      felt.expression === this.resting?.expression
      && Math.abs(felt.intensity - this.resting.intensity) < VISIBLE_STEP
      // Her body joins in also when the feeling has grown strong in small steps.
      && (felt.intensity < STRONG_FEELING || this.resting.intensity >= STRONG_FEELING)
    ) return;
    this.rest(felt, now);
  }

  /** The expression of her feeling, or rest when nothing has told of one for a while. */
  private feltNow(now: number): FeltExpression {
    if (now >= this.readAt + DEFAULT_EMOTION_TELEMETRY_STALE_AFTER_MS) this.reading = null;
    return this.reading
      ? expressionOfFeeling(this.reading, this.resting?.expression ?? AT_REST.expression)
      : AT_REST;
  }

  private rest(felt: FeltExpression, now: number): EmbodimentActionPayload {
    this.resting = felt;
    this.restedAt = now;
    return this.show({
      ...felt,
      provenance: 'automatic',
      ...(felt.intensity >= STRONG_FEELING ? { pose: 'mood' } : {}),
      holdMs: AUTOMATIC_HOLD_MS,
    });
  }

  private lookAgainAt(time: number): void {
    this.nextLook = setTimeout(() => { this.follow(); }, time - Date.now());
    this.nextLook.unref();
  }

  private show(action: Omit<EmbodimentActionPayload, 'id' | 'timestamp'>): EmbodimentActionPayload {
    const shown = parseEmbodimentAction({
      ...action,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
    });
    void this.eventBus.emit('agent.embodiment.action', shown);
    return shown;
  }
}
