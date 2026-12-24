import { randomUUID } from 'node:crypto';
import {
  parseEmbodimentAction,
  type EmbodimentActionPayload,
} from '../../shared/contracts/embodiment-action.js';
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

/** What she asks of her body. She keeps what she leaves out. */
export type EmbodimentChoice = Partial<
  Pick<EmbodimentActionPayload, 'expression' | 'intensity' | 'gesture' | 'gaze' | 'pose' | 'holdMs'>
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
  private chosen: EmbodimentActionPayload | null = null;
  private chosenUntil = -Infinity;
  private movedAt: number[] = [];
  private nextLook: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly eventBus: EventBus) {
    eventBus.on('agent.emotion.snapshot', (snapshot) => { this.feel(snapshot); });
  }

  /** Shows her choice at once, or says how long she has to wait after moving too often. */
  move(choice: EmbodimentChoice): { shown: EmbodimentActionPayload } | { waitMs: number } {
    const now = Date.now();
    this.movedAt = this.movedAt.filter(at => now - at < MOVE_WINDOW_MS);
    const [first] = this.movedAt;
    if (first !== undefined && this.movedAt.length >= MOVES_PER_WINDOW) {
      return { waitMs: first + MOVE_WINDOW_MS - now };
    }
    const held = now < this.chosenUntil ? this.chosen : null;
    const present = held ?? this.resting ?? AT_REST;
    const shown = this.show({
      // Not the gesture: she makes it once.
      gaze: held?.gaze,
      pose: held?.pose,
      ...choice,
      provenance: 'chosen',
      expression: choice.expression ?? present.expression,
      intensity: choice.intensity ?? (choice.expression ? CHOSEN_INTENSITY : present.intensity),
      holdMs: choice.holdMs ?? CHOSEN_HOLD_MS,
    });
    this.movedAt.push(now);
    this.chosen = shown;
    this.chosenUntil = now + shown.holdMs;
    this.follow();
    return { shown };
  }

  private feel({ trigger, vad, discrete, confidence, channelId }: EventMap['agent.emotion.snapshot']): void {
    // A `vad_shift` repeats the state of the turn that queued its appraisal. It
    // can come after the next turn and would put the older feeling back.
    // Zero confidence is no reading at all, not a neutral one.
    if (trigger === 'vad_shift' || confidence === 0 || !isHerOwnTime(channelId)) return;
    this.reading = { vad, discrete, confidence };
    this.readAt = Date.now();
    this.follow();
  }

  /** Lets her face follow her feeling, unless she holds it herself or it has only just changed. */
  private follow(): void {
    clearTimeout(this.nextLook);
    const now = Date.now();
    const fadesAt = this.readAt + DEFAULT_EMOTION_TELEMETRY_STALE_AFTER_MS;
    if (now >= fadesAt) this.reading = null;

    const freeAt = Math.max(this.chosenUntil, this.restedAt + AUTOMATIC_HOLD_MS);
    if (now < freeAt) {
      this.lookAgainAt(freeAt);
      return;
    }
    if (this.reading) this.lookAgainAt(fadesAt);
    else if (!this.resting) return;

    const felt = this.reading
      ? expressionOfFeeling(this.reading, this.resting?.expression ?? AT_REST.expression)
      : AT_REST;
    const strong = felt.intensity >= STRONG_FEELING;
    if (
      felt.expression === this.resting?.expression
      && Math.abs(felt.intensity - this.resting.intensity) < VISIBLE_STEP
      // Her body joins in also when the feeling has grown strong in small steps.
      && (!strong || this.resting.intensity >= STRONG_FEELING)
    ) return;
    this.resting = felt;
    this.restedAt = now;
    this.show({
      ...felt,
      provenance: 'automatic',
      ...(strong ? { pose: 'mood' } : {}),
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
