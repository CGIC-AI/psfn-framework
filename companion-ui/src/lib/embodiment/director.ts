import type { EmbodimentActionPayload, EmbodimentBlush, EmbodimentEars, EmbodimentExpression, EmbodimentEyes, EmbodimentGaze, EmbodimentGesture, EmbodimentTail } from './protocol.js';
import { smoothstep } from './ease.js';
import { MoodTimeline, RELEASE_SECONDS } from './moods.js';

/** What suits her in particular, as her package says. */
export interface Manners {
  /** How often each idle motion gets its turn, 0 to 1. One that is not named counts as 1. */
  readonly idle: Readonly<Record<string, number>>;
  readonly gestures: readonly EmbodimentGesture[];
}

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

type Movement = Pick<EmbodimentActionPayload, 'expression' | 'intensity' | 'gesture' | 'gaze' | 'pose' | 'ears' | 'tail' | 'eyes' | 'blush' | 'motion' | 'holdMs' | 'keepMs'>;

/** Her first answer to something that happens on this screen, before the conversation knows of it. */
export type Reaction = Omit<Movement, 'gesture'>;

/** `none` also after a gesture that was broken off. */
export type GestureState = 'playing' | 'over' | 'none';

export type HeadGesture = Extract<EmbodimentGesture, 'nod' | 'head_shake'>;

/** Seconds of the way into a gesture, back out of it, and from one loop into another. */
const FADES = { gesture: 0.4, back: 0.7, loop: 0.9 } as const;
/** Seconds in which the head comes back from a nod that was broken off. */
const HEAD_BACK = 0.15;
/** A variant plays twice before the next one, and only ever changes where its loop closes. */
const LOOPS_PER_VARIANT = 2;
/** Seconds she stands quietly before she does something small. */
const QUIET: readonly [number, number] = [9, 24];
const MAX_OUTGOING = 4;
/** A connection that comes back brings the last actions again. The one that her light comes from may be hours old. */
const REMEMBERED_ACTIONS = 4096;
const HEAD_GESTURE_SECONDS: Readonly<Record<HeadGesture, number>> = { nod: 1.1, head_shake: 1.4 };

const isHeadGesture = (gesture: EmbodimentGesture | undefined): gesture is HeadGesture =>
  gesture === 'nod' || gesture === 'head_shake';

/**
 * Decides what the body does: a looping base that follows the conversation, single gestures and strong
 * moods over it, and the way between them. Knows nothing about three.js; time only moves in `advance` and `skip`.
 */
export class Director {
  readonly moods = new MoodTimeline();
  private motions: MotionInfo[] = [];
  private readonly lastVariant = new Map<string, string>();
  private live: (MotionLayer & { from: number })[] = [];
  private fade: { time: number; seconds: number } = { time: 0, seconds: 0 };
  private loops = 0;
  private idles: string | null = null;
  private queue: MotionInfo[] = [];
  private turn: TurnState = 'idle';
  private acting: { movement: Movement; chosen: boolean; left: number } | null = null;
  /** Seconds until she shifts her weight, looks around or does something else that is small. */
  private quiet: number;
  private twitches = 0;
  private readonly known = new Set<string>();
  private head: { gesture: HeadGesture; time: number; /** Seconds that are left once it was broken off. */ left?: number } | null = null;
  /** The head is at rest only between two gestures, so the newest waits for the one under way. */
  private nextHead: HeadGesture | null = null;
  /** True once the newest gesture was broken off, and before there was one. */
  private cut = true;

  constructor(private readonly random: () => number = Math.random, private readonly manners: Manners | null = null) { this.quiet = this.between(...QUIET); }

  get layers(): readonly MotionLayer[] { return this.live; }

  /** What she was asked to do with ears and tail, and how often to twitch an ear so far. */
  get wish(): { ears: EmbodimentEars | null; tail: EmbodimentTail | null; twitches: number } {
    const { ears = null, tail = null } = this.acting?.movement ?? {};
    return { ears, tail, twitches: this.twitches };
  }

  /** What she was asked to do with her eyelids and her cheeks. */
  get face(): { eyes: EmbodimentEyes | null; blush: EmbodimentBlush | null } {
    const { eyes = null, blush = null } = this.acting?.movement ?? {};
    return { eyes, blush };
  }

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

  /** How much of that gesture still shows; less than 1 only after it was broken off. */
  get headShare(): number { return smoothstep((this.head?.left ?? HEAD_BACK) / HEAD_BACK); }

  /** The gestures she knows: those of the head, and those that suit her and that she has a motion for. */
  get gestures(): readonly EmbodimentGesture[] {
    const known = this.motions.flatMap(({ kind, loop, gesture }) => (kind === 'gesture' && !loop && gesture && (this.manners?.gestures.includes(gesture) ?? true) ? [gesture] : []));
    return [...new Set<EmbodimentGesture>(['nod', 'head_shake', ...known])];
  }

  /** How the newest gesture is going. It is over once she is back from it, or when it ended while nobody drew her. */
  get gesture(): GestureState {
    const playing = this.head !== null || this.live.some(layer =>
      layer.motion.kind === 'gesture' && !(layer === this.current && layer.time >= layer.motion.duration));
    return playing ? 'playing' : this.cut ? 'none' : 'over';
  }

  /** Breaks a gesture off; she comes back from wherever it is. */
  dropGesture(): void {
    this.nextHead = null;
    if (this.head) { this.head.left ??= HEAD_BACK; this.cut = true; }
    this.queue = this.queue.filter(({ kind }) => kind !== 'gesture');
    if (this.current?.motion.kind !== 'gesture') return;
    const loops = this.motions.filter(({ loop }) => loop);
    const fitting = loops.filter(({ kind }) => kind === this.state);
    const next = this.another(this.state, fitting.length ? fitting : loops.filter(({ kind }) => kind === 'idle'));
    if (next) this.start(next, FADES.back);
  }

  /** True during a gesture or the body of a strong mood. */
  get performing(): boolean { return this.current?.motion.loop === false; }

  /** True while she comes back from it. */
  get recovering(): boolean {
    return this.current?.motion.loop === true && this.live.some(({ motion }) => !motion.loop);
  }

  /** The loop that she idles in, or goes back to once nothing else is asked of her. Null before the first one. */
  get idle(): string | null {
    return this.motions.some(({ id }) => id === this.idles) ? this.idles : null;
  }

  /** Begins with this loop at once, without a way into it. False when it is no idle motion of hers. */
  settle(id: string): boolean {
    const motion = this.motions.find(one => one.id === id && one.kind === 'idle' && one.loop);
    if (!motion) return false;
    this.live = [{ motion, slot: 0, time: 0, weight: 1, from: 1 }];
    this.fade = { time: 0, seconds: 0 };
    this.loops = 0;
    this.lastVariant.set('idle', this.idles = id);
    return true;
  }

  /** Motions may arrive while she is already on screen; the next one that fits is used at once. */
  addMotion(motion: MotionInfo): void { this.motions.push(motion); }

  /** A motion that is playing right now fades out as soon as something else fits. */
  dropMotion(id: string): void { this.motions = this.motions.filter(motion => motion.id !== id); }

  setTurn(turn: TurnState): void { this.turn = turn; }

  /** The newest action replaces the one before it. False when it is a repeat. */
  act(action: EmbodimentActionPayload): boolean {
    const { id, provenance } = action;
    if (this.known.has(id)) return false;
    this.known.add(id);
    if (this.known.size > REMEMBERED_ACTIONS) this.known.delete([...this.known][0]!);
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
    const holdSeconds = (movement.keepMs ?? movement.holdMs) / 1000;
    const named = this.motions.find(({ id }) => id === movement.motion);
    this.acting = { movement, chosen, left: holdSeconds };
    this.moods.show(movement.expression, movement.intensity, holdSeconds);
    if (movement.ears === 'twitch') this.twitches += 1;

    const once = (kind: 'gesture' | 'mood', fits: (motion: MotionInfo) => boolean): MotionInfo | undefined =>
      this.another(kind, this.motions.filter(motion => motion.kind === kind && !motion.loop && fits(motion)));
    // The head alone, on top of whatever her hands do. The whole body nods where a motion is named.
    if (isHeadGesture(movement.gesture)) this.nextHead = movement.gesture;
    const gesture = movement.gesture && !isHeadGesture(movement.gesture)
      ? once('gesture', motion => motion.gesture === movement.gesture) : undefined;
    if (!this.head) this.startHead();
    const mood = movement.pose === 'mood' ? once('mood', motion => motion.expression === movement.expression) : undefined;
    this.queue = [named?.loop === false ? named : undefined, gesture, mood].filter(motion => motion !== undefined);
    const next = this.queue.shift();
    if (next) this.start(next, FADES.gesture);
    if (gesture || isHeadGesture(movement.gesture)) this.cut = false;
  }

  /**
   * Time that nobody saw. What would be over by now is over: what she holds, and what plays once, also if it still
   * waited its turn. A picture that comes late skips a moment too, and then everything that waits has to stay.
   */
  skip(seconds: number): void {
    const { current, head, nextHead, queue } = this;
    let left = seconds - (current ? current.motion.duration - current.time : 0);
    while (queue[0] && left >= queue[0].duration) left -= queue.shift()!.duration;
    if (head && nextHead && head.time + seconds >= HEAD_GESTURE_SECONDS[head.gesture] + HEAD_GESTURE_SECONDS[nextHead]) {
      this.nextHead = null;
    }
    this.pass(seconds);
    for (const layer of this.live) this.play(layer, seconds);
    this.crossFade(seconds);
  }

  private pass(seconds: number): void {
    this.moods.advance(seconds);
    if (this.head) {
      this.head.time += seconds;
      if (this.head.left !== undefined) this.head.left -= seconds;
      if (this.head.time >= HEAD_GESTURE_SECONDS[this.head.gesture] || (this.head.left ?? 1) <= 0) this.startHead();
    }
    if (this.acting && (this.acting.left -= seconds) <= 0) {
      this.acting = null;
      this.queue = [];
    }
  }

  /** `still` keeps one relaxed pose while feelings come and go on the face. */
  advance(dt: number, still = false): void {
    this.pass(dt);
    if (still) { this.rest(); return; }
    for (const layer of this.live) this.play(layer, dt);
    this.crossFade(dt);
    this.choose(dt);
  }

  private startHead(): void {
    this.head = this.nextHead && { gesture: this.nextHead, time: 0 };
    this.nextHead = null;
  }

  private rest(): void {
    if (this.gesture === 'playing') this.cut = true;
    this.queue = [];
    this.head = this.nextHead = null;
    const idle = this.motions.find(motion => motion.kind === 'idle' && motion.loop);
    this.live = idle ? [{ motion: idle, slot: 0, time: 0, weight: 1, from: 1 }] : [];
    if (idle) this.idles = idle.id;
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
    const { fade } = this;
    if (fade.time >= fade.seconds) return;
    fade.time = Math.min(fade.seconds, fade.time + dt);
    const share = smoothstep(fade.time / fade.seconds);
    for (const layer of this.live) layer.weight = layer === this.current ? share : layer.from * (1 - share);
    if (share === 1) this.live = this.live.slice(-1);
  }

  private choose(dt: number): void {
    const playing = this.current;
    const single = playing !== undefined && !playing.motion.loop;
    if (single) {
      const next = this.queue[0];
      // She is on her way back before the last pose could freeze.
      if (playing.time < playing.motion.duration - (next ? FADES.gesture : FADES.back) / 2) return;
      if (next) { this.queue.shift(); this.start(next, FADES.gesture); return; }
    }
    // Looked up each time, because a motion may arrive while she holds it already.
    const held = this.motions.find(({ id, loop }) => loop && id === this.acting?.movement.motion);
    const fitting = held ? [held] : this.motions.filter(motion => motion.kind === this.state && motion.loop);
    const choices = fitting.length ? fitting : this.motions.filter(motion => motion.kind === 'idle' && motion.loop);
    if (playing && choices.includes(playing.motion)) {
      if (this.fidget(dt) || this.loops < LOOPS_PER_VARIANT || choices.length < 2) return;
    }
    const next = this.another(this.state, choices);
    // Where some get more turns than others, it may be the same one again.
    if (next && next === playing?.motion) this.loops = 0;
    else if (next) this.start(next, single ? FADES.back : FADES.loop);
  }

  /** Nobody stands still for long. True when she has just begun to do something small. */
  private fidget(dt: number): boolean {
    if (this.state !== 'idle' || this.acting) { this.quiet = Math.max(this.quiet, QUIET[0]); return false; }
    this.quiet -= dt;
    if (this.quiet > 0) return false;
    this.quiet = this.between(...QUIET);
    const next = this.another('fidget', this.motions.filter(motion => motion.kind === 'idle' && !motion.loop));
    if (!next || (this.manners && this.random() >= (this.manners.idle[next.id] ?? 1))) return false;
    this.start(next, FADES.back);
    return true;
  }

  /** One of these motions, and never the same twice in a row. */
  private another(group: string, choices: readonly MotionInfo[]): MotionInfo | undefined {
    if (this.manners && choices.some(({ id, kind, loop }) => kind === 'idle' && loop && this.manners!.idle[id] !== undefined)) return this.weighed(choices, this.manners.idle);
    const others = choices.filter(({ id }) => id !== this.lastVariant.get(group));
    const from = others.length ? others : choices;
    const next = from[Math.min(from.length - 1, Math.floor(this.random() * from.length))];
    if (next) this.lastVariant.set(group, next.id);
    return next;
  }

  /** One of these motions, each as often as it should have its turn. */
  private weighed(choices: readonly MotionInfo[], shares: Manners['idle']): MotionInfo | undefined {
    const often = ({ id }: MotionInfo): number => shares[id] ?? 1;
    let left = this.random() * choices.reduce((sum, one) => sum + often(one), 0);
    return choices.find(one => (left -= often(one)) < 0) ?? choices[0];
  }

  private between(low: number, high: number): number { return low + (high - low) * this.random(); }

  private start(motion: MotionInfo, seconds: number): void {
    const { current } = this;
    // It leaves by itself only when it is nearly done.
    if (current?.motion.kind === 'gesture' && current.time < current.motion.duration - FADES.gesture) this.cut = true;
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
    this.fade = { time: 0, seconds: first ? 0 : seconds };
    this.loops = 0;
    if (motion.kind === 'idle' && motion.loop) this.idles = motion.id;
    if (motion.kind === 'mood') this.moods.holdAtLeast(motion.duration - RELEASE_SECONDS);
  }
}
