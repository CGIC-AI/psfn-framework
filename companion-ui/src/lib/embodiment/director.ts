import type {
  EmbodimentActionPayload, EmbodimentExpression, EmbodimentGaze, EmbodimentGesture,
} from '../../../../src/shared/contracts/embodiment-action.js';
import { smoothstep } from './ease.js';
import { MoodTimeline, RELEASE_SECONDS } from './moods.js';

/** What the conversation is doing right now; the page already knows, the stage only follows. */
export type TurnState = 'idle' | 'listening' | 'thinking' | 'talking';

export interface MotionInfo {
  readonly id: string;
  readonly kind: TurnState | 'mood' | 'gesture';
  readonly expression?: EmbodimentExpression | undefined;
  readonly gesture?: EmbodimentGesture | undefined;
  readonly loop: boolean;
  /** Seconds. */
  readonly duration: number;
}

/** One motion that currently takes part in the pose. The weights of all layers always add up to 1. */
export interface MotionLayer {
  readonly motion: MotionInfo;
  /** Tells two overlapping runs of the same motion apart. */
  readonly slot: number;
  /** Seconds into the motion. */
  time: number;
  weight: number;
}

type Movement = Pick<EmbodimentActionPayload, 'expression' | 'intensity' | 'gesture' | 'gaze' | 'pose' | 'holdMs'>;

/** Her first answer to something that happens on this screen, before the conversation knows of it. */
export type Reaction = Omit<Movement, 'gesture'>;

export type HeadGesture = Extract<EmbodimentGesture, 'nod' | 'head_shake'>;

const FADE_SECONDS = 0.4;
/** A variant plays twice before the next one, and only ever changes where its loop closes. */
const LOOPS_PER_VARIANT = 2;
const MAX_OUTGOING = 4;
const HEAD_GESTURE_SECONDS: Readonly<Record<HeadGesture, number>> = { nod: 1.1, head_shake: 1.4 };

const isHeadGesture = (gesture: EmbodimentGesture | undefined): gesture is HeadGesture =>
  gesture === 'nod' || gesture === 'head_shake';

/**
 * Decides what the body does: a looping base that follows the conversation, single gestures and strong
 * moods over it, and the way between them. Knows nothing about three.js; time only moves in `advance`.
 */
export class Director {
  readonly moods = new MoodTimeline();
  private motions: MotionInfo[] = [];
  private readonly lastVariant = new Map<string, string>();
  private live: (MotionLayer & { from: number })[] = [];
  private fade = FADE_SECONDS;
  private loops = 0;
  private queue: MotionInfo[] = [];
  private turn: TurnState = 'idle';
  private acting: { movement: Movement; chosen: boolean; left: number } | null = null;
  /** The last action of each kind; a delivery can come twice. */
  private readonly known = new Map<EmbodimentActionPayload['provenance'], string>();
  private head: { gesture: HeadGesture; time: number } | null = null;
  /** The head is at rest only between two gestures, so the newest waits for the one under way. */
  private nextHead: HeadGesture | null = null;

  get layers(): readonly MotionLayer[] { return this.live; }

  /** Where she was asked to look, or null when her eyes follow the conversation. */
  get gaze(): EmbodimentGaze | null { return this.acting?.movement.gaze ?? null; }

  /** The state her body and eyes express: an asked-for pose first, otherwise the conversation. */
  get state(): TurnState {
    const pose = this.acting?.movement.pose;
    return pose === undefined || pose === 'mood' ? this.turn : pose;
  }

  /** A nod or shake made with the head alone, from 0 to 1 through the gesture. */
  get headGesture(): { gesture: HeadGesture; progress: number } | null {
    return this.head && { gesture: this.head.gesture, progress: this.head.time / HEAD_GESTURE_SECONDS[this.head.gesture] };
  }

  /** True during a gesture or the body of a strong mood. */
  get performing(): boolean { return this.current?.motion.loop === false; }

  /** True while she comes back from it. */
  get recovering(): boolean {
    return this.current?.motion.loop === true && this.live.some(({ motion }) => !motion.loop);
  }

  /** Motions may arrive while she is already on screen; the next one that fits is used at once. */
  addMotion(motion: MotionInfo): void { this.motions.push(motion); }

  /** A motion that is playing right now fades out as soon as something else fits. */
  dropMotion(id: string): void { this.motions = this.motions.filter(motion => motion.id !== id); }

  setTurn(turn: TurnState): void { this.turn = turn; }

  /** The newest action replaces the one before it. False when it is a repeat. */
  act(action: EmbodimentActionPayload): boolean {
    const { id, provenance } = action;
    if (this.known.get(provenance) === id) return false;
    this.known.set(provenance, id);
    if (provenance === 'automatic') this.moods.settle(action.expression, action.intensity);
    this.perform(action, provenance === 'chosen');
    return true;
  }

  /** False while she acts out something she chose herself. */
  react(reaction: Reaction): boolean {
    if (this.acting?.chosen) return false;
    this.perform(reaction, false);
    return true;
  }

  private perform(movement: Movement, chosen: boolean): void {
    const holdSeconds = movement.holdMs / 1000;
    this.acting = { movement, chosen, left: holdSeconds };
    this.moods.show(movement.expression, movement.intensity, holdSeconds);

    const gesture = this.motions.find(motion => motion.kind === 'gesture' && motion.gesture === movement.gesture);
    if (!gesture && isHeadGesture(movement.gesture)) this.nextHead = movement.gesture;
    if (!this.head) this.startHead();
    const mood = movement.pose === 'mood'
      ? this.motions.find(motion => motion.kind === 'mood' && motion.expression === movement.expression)
      : undefined;
    this.queue = [gesture, mood].filter(motion => motion !== undefined);
    const next = this.queue.shift();
    if (next) this.start(next);
  }

  /** `still` keeps one relaxed pose while feelings come and go on the face. */
  advance(dt: number, still = false): void {
    this.moods.advance(dt);
    if (this.head && (this.head.time += dt) >= HEAD_GESTURE_SECONDS[this.head.gesture]) this.startHead();
    if (this.acting && (this.acting.left -= dt) <= 0) {
      this.acting = null;
      this.queue = [];
    }
    if (still) { this.rest(); return; }
    for (const layer of this.live) this.play(layer, dt);
    this.crossFade(dt);
    this.choose();
  }

  private startHead(): void {
    this.head = this.nextHead && { gesture: this.nextHead, time: 0 };
    this.nextHead = null;
  }

  private rest(): void {
    this.queue = [];
    this.head = this.nextHead = null;
    const idle = this.motions.find(motion => motion.kind === 'idle');
    this.live = idle ? [{ motion: idle, slot: 0, time: 0, weight: 1, from: 1 }] : [];
  }

  private get current(): MotionLayer | undefined { return this.live.at(-1); }

  private play(layer: MotionLayer, dt: number): void {
    const { motion } = layer;
    layer.time += dt;
    if (!motion.loop) layer.time = Math.min(layer.time, motion.duration);
    else if (layer.time >= motion.duration) {
      if (layer === this.current) this.loops += Math.floor(layer.time / motion.duration);
      layer.time %= motion.duration;
    }
  }

  private crossFade(dt: number): void {
    if (this.fade >= FADE_SECONDS) return;
    this.fade = Math.min(FADE_SECONDS, this.fade + dt);
    const share = smoothstep(this.fade / FADE_SECONDS);
    for (const layer of this.live) layer.weight = layer === this.current ? share : layer.from * (1 - share);
    if (share === 1) this.live = this.live.slice(-1);
  }

  private choose(): void {
    const playing = this.current;
    if (playing && !playing.motion.loop) {
      if (playing.time < playing.motion.duration) return;
      const next = this.queue.shift();
      if (next) { this.start(next); return; }
    }
    const fitting = this.motions.filter(motion => motion.kind === this.state && motion.loop);
    const choices = fitting.length ? fitting : this.motions.filter(motion => motion.kind === 'idle' && motion.loop);
    const kind = choices[0]?.kind;
    if (kind === undefined) return;
    const same = playing !== undefined && choices.includes(playing.motion);
    if (same && (this.loops < LOOPS_PER_VARIANT || choices.length < 2)) return;
    const last = choices.findIndex(motion => motion.id === this.lastVariant.get(kind));
    const next = choices[(last + 1) % choices.length]!;
    this.lastVariant.set(kind, next.id);
    this.start(next);
  }

  private start(motion: MotionInfo): void {
    // The strongest few carry the pose, so even a state that flickers never piles up layers.
    const strongest = [...this.live].sort((a, b) => b.weight - a.weight).slice(0, MAX_OUTGOING);
    this.live = this.live.filter(layer => layer.weight > 0 && strongest.includes(layer));
    const total = this.live.reduce((sum, layer) => sum + layer.weight, 0);
    for (const layer of this.live) layer.weight = layer.from = layer.weight / total;
    const used = this.live.filter(layer => layer.motion.id === motion.id).map(layer => layer.slot);
    let slot = 0;
    while (used.includes(slot)) slot += 1;
    const first = this.live.length === 0;
    this.live.push({ motion, slot, time: 0, weight: first ? 1 : 0, from: 0 });
    this.fade = first ? FADE_SECONDS : 0;
    this.loops = 0;
    if (motion.kind === 'mood') this.moods.holdAtLeast(motion.duration - RELEASE_SECONDS);
  }
}
