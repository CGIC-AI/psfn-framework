import { EMBODIMENT_EXPRESSIONS, holdFor, type EmbodimentExpression, type EmbodimentGesture } from '../protocol.js';
import type { PERSON as PERSON_ON_STAGE } from '../reach/posing.js';
import type { Effector } from '../reach/effectors.js';
import { openSpeaker, type Speaker } from '../speech/speaker.js';
import { StreamedSpeech } from '../speech/speech.js';
import type { EmbodimentStage, StageObjects } from '../stage.js';
import { LIMITS, ticksFor, VIEWER, type Abilities, type ActionResult, type Anchor, type Claim, type GestureHand, type Hand, type Point, type Target } from './catalog.js';
import type { CueTrack } from './cues.js';
import type { SpeechChunk } from './messages.js';
import type { Destination, Doing, HeldObjects, Performer, Posture, SoundState } from './performer.js';
import { ActionScheduler, type ActionSession } from './scheduler.js';
import { ControllerLink, type ControllerLinkOptions } from './socket.js';

/** An anchor and where it is right now. */
export interface AnchorPlace extends Anchor { readonly at: Point }

/** How the page plays the sound of a line. */
export interface LineSound {
  readonly start: (text: string, cues: CueTrack) => void;
  readonly state: () => SoundState;
  /** Fades out within 15 ms. Called after every line, also after one that was heard to its end. */
  readonly stop: () => void;
  /** Takes a piece of a line that a controller streams; false when no line waits for it. Without this a controller is offered captions only. */
  readonly receive?: (chunk: SpeechChunk) => boolean;
}

/** What the page around the stage contributes. */
export interface ActionPage {
  /** Shows a line, also one that is heard, or nothing for null. */
  readonly caption: (text: string | null) => void;
  /** Without it lines are streamed: `unmute` turns that on, and `speech` takes their sound. */
  readonly sound?: LineSound;
  /** Places she can look at or reach for, besides those of the scene. Asked anew each time. */
  readonly anchors?: () => readonly AnchorPlace[];
  /** Every `wss` address of a controller that the person may choose for `link`. */
  readonly addresses?: readonly string[];
  /** Hears every result of that controller too. */
  readonly onResult?: ControllerLinkOptions['onResult'];
  /** Called once a step. */
  readonly step?: () => void;
}

const STEP_MS = 1000 / 60;
/** What was missed in a longer pause than this is not made up for, because every action would be over anyway, in milliseconds. */
const LONGEST_PAUSE = 70_000;
/** How often the clock is looked at while the page is hidden. A browser draws nothing there, but a controller wants its answers. */
const HIDDEN_MS = 250;
/** Outlasts every action; the scheduler is what ends it. */
const HOLD_MS = LIMITS.holdMs * 2;
/** How long a feeling or a look takes to go when nobody asks for it any more. */
const LEAVE_MS = 500;
/** A hand that came no nearer, by more than this in metres, for so many steps will not get there. */
const NEARER = 0.001;
const STALLED = ticksFor(500);
/** What she looks at may be out of her sight for so many of her steps, for example while she turns. */
const UNSEEN = ticksFor(500);
/** The hand is there; see `run.ts`. */
const THERE = 0.02;

/** The stage acts out each id once, so no two of these objects may use the same one. */
let asked = 0;

const PERSON: typeof PERSON_ON_STAGE = 'person';
const OWNER = 'action';
const SIDES = ['left', 'right'] as const satisfies readonly Hand[];
const WRIST = { left: 'leftHand', right: 'rightHand' } as const satisfies Record<Hand, Effector>;
/** What the person has in hand when they hold this part. Feet and hips carry everything above them. */
const HELD: Readonly<Record<Effector, readonly Claim[]>> = {
  leftHand: ['leftArm'], rightHand: ['rightArm'], head: ['gaze'], hips: ['base'], leftFoot: ['base'], rightFoot: ['base'],
};

/** How near a hand has come so far, and how many steps the figure had taken then. */
interface Approach { best: number; since: number }

const isReason = (why: string): why is Exclude<Doing, boolean> => why === 'unreachable' || why === 'blocked' || why === 'missingTarget' || why === 'unsupported';

/** The body of the actions, as the stage offers it. */
class StageBody implements Performer {
  private target: Target | null = null;
  /** How many steps she had taken when she last saw it. */
  private seenAt = 0;
  private sentAway = false;
  private readonly refused = new Map<Hand, Doing>();
  private face: { readonly name: EmbodimentExpression; readonly weight: number } | null = null;
  private looking = false;
  private readonly approaches = new Map<Hand, Approach>();

  constructor(private readonly stage: EmbodimentStage, private readonly page: ActionPage, private readonly voice: () => LineSound | null) {}

  get abilities(): Abilities {
    const able = this.stage.abilities;
    const say = this.voice() ? ['caption', 'sound'] as const : ['caption'] as const;
    const none: Abilities = { lookAt: [], expressions: [], gestures: [], say, reach: [], moveTo: false, sit: false, stand: false, pickUp: [], place: [] };
    if (!able) return none;
    const walks = able.travels && !able.calm;
    const hands = able.calm ? [] : this.objects?.able ?? [];
    return {
      lookAt: ['viewer', 'anchor', 'point'],
      expressions: EMBODIMENT_EXPRESSIONS,
      // A motion of the whole body takes both arms.
      gestures: able.gestures.map(name => ({ name, hands: [...this.stage.arms?.hands(name) ?? [], 'both'] })),
      say,
      reach: able.poses ? ['left', 'right'] : [],
      // She may always get up again.
      moveTo: walks, sit: walks, stand: able.travels, pickUp: hands, place: hands,
    };
  }

  get posture(): Posture { return this.stage.posture; }
  get seat(): string | null { return this.stage.seat; }
  get held(): HeldObjects {
    const { objects } = this;
    const [left, right] = [objects?.holds('left'), objects?.holds('right')];
    return { ...(left && { left }), ...(right && { right }) };
  }
  private get objects(): StageObjects | null { return this.stage.objects; }

  get anchors(): readonly AnchorPlace[] {
    const own = this.stage.room?.anchors.map(({ id, kind, world: { p: [x, y, z] } }) => ({ id, kind, at: { x, y, z } })) ?? [];
    return [...own, ...this.page.anchors?.() ?? []];
  }

  private find(target: Target): Point | null {
    return typeof target === 'string' ? this.anchors.find(({ id }) => id === target)?.at ?? null : target;
  }

  look(target: Target | null): void {
    const place = target === null || target === VIEWER ? null : target;
    const looking = target === VIEWER;
    this.target = place;
    this.seenAt = this.stage.steps;
    if (place) this.seeing(); else this.stage.look(null);
    if (looking !== this.looking) { this.looking = looking; this.act(); }
  }

  seeing(): Doing {
    const { stage, target } = this;
    if (target === null) return true;
    const at = this.find(target);
    stage.look(at && [at.x, at.y, at.z]);
    if (!at) return 'missingTarget';
    if (stage.sees) this.seenAt = stage.steps;
    return stage.steps - this.seenAt >= UNSEEN ? 'unreachable' : stage.sees;
  }

  express(name: string | null, weight: number): void {
    this.face = name === null ? null : { name: name as EmbodimentExpression, weight };
    this.act();
  }

  gesture(name: string, hand: GestureHand): void {
    if (hand === 'both') this.act(name as EmbodimentGesture); else this.stage.arms?.play(name as EmbodimentGesture, hand);
  }
  gesturing(hand: GestureHand): boolean | 'blocked' {
    const state = hand === 'both' ? this.stage.gesture : this.stage.arms?.state(hand) ?? 'none';
    return state === 'none' ? 'blocked' : state === 'playing';
  }
  dropGesture(hand: GestureHand): void { if (hand === 'both') this.stage.dropGesture(); else this.stage.arms?.drop(hand); }

  reach(hand: Hand, target: Target | null): void {
    this.approaches.delete(hand);
    const at = target && this.find(target);
    this.stage.reach(WRIST[hand], at ? [at.x, at.y, at.z] : null, { owner: OWNER });
    if (at) this.approaches.set(hand, { best: Infinity, since: this.stage.steps });
  }

  gap(hand: Hand): number | 'unreachable' | 'blocked' | 'missingTarget' {
    const approach = this.approaches.get(hand);
    if (!approach) return 'missingTarget';
    const held = this.stage.held.find(({ effector, owner }) => effector === WRIST[hand] && owner === OWNER);
    // The stage lets go of everything when it pauses, opens a live room or changes the figure.
    if (!held) return 'blocked';
    const { missing } = held;
    const { steps } = this.stage;
    if (missing <= THERE || missing < approach.best - NEARER) approach.since = steps;
    approach.best = Math.min(approach.best, missing);
    // Counted in her own steps: a body that nobody draws does not move, which says nothing about its reach.
    if (steps - approach.since < STALLED) return missing;
    return this.objects?.blocked(hand) ? 'blocked' : 'unreachable';
  }

  go(to: Destination): void { this.sentAway = this.stage.go(to); }
  travelling(): Doing {
    const { going } = this.stage;
    // Somebody holds her feet, or took the way back.
    if (!this.sentAway || going === 'none') return 'blocked';
    return going === 'going' ? true : going === 'there' ? false : going;
  }
  stay(): void { this.stage.halt(); }

  handle(hand: Hand, task: 'pickUp' | 'place', target: string): void {
    const why = this.objects ? this.objects[task](hand, target) : 'missingTarget';
    if (why === null) this.refused.delete(hand); else this.refused.set(hand, isReason(why) ? why : 'blocked');
  }
  handling(hand: Hand): Doing {
    const state = this.refused.get(hand) ?? this.objects?.state(hand) ?? 'blocked';
    if (typeof state === 'boolean') return state;
    return state === 'running' ? true : state === 'succeeded' ? false : isReason(state) ? state : 'blocked';
  }
  dropTask(hand: Hand): void { this.objects?.interrupt(hand); }

  caption(text: string | null): void { this.page.caption(text); }
  startSound(text: string, cues: CueTrack): void {
    this.page.caption(text);
    this.voice()?.start(text, cues);
  }
  sound(): SoundState { return this.voice()?.state() ?? { phase: 'failed', reason: 'audioUnavailable' }; }
  stopSound(): void {
    this.page.caption(null);
    this.voice()?.stop();
  }
  mouth(shape: Parameters<Performer['mouth']>[0]): void { this.stage.setMouth(shape); }

  /** The stage knows one thing at a time that she does, so each request names everything that is still wanted. */
  private act(gesture?: EmbodimentGesture): void {
    const { face, looking } = this;
    this.stage.act({
      id: `action-${asked += 1}`, timestamp: new Date().toISOString(), provenance: 'chosen',
      expression: face?.name ?? 'neutral', intensity: face?.weight ?? 0,
      ...(looking && { gaze: 'partner' as const }), ...(gesture && { gesture }),
      ...holdFor(face || looking ? HOLD_MS : LEAVE_MS),
    });
  }
}

/** The same sound for a controller, where it takes what one streams. */
const streamed = (sound: LineSound): { readonly receive: NonNullable<LineSound['receive']> } | null => (sound.receive ? { receive: chunk => sound.receive!(chunk) } : null);

/**
 * Actions for a figure on a stage. Keeps their clock, takes an arm away from them as soon as the person holds it, and ends
 * all of them when the page is paused or hidden; afterwards she takes new ones. While it is in use nobody else should call `act`, `reach`, `look`, `go` or `setMouth` on that stage.
 */
export class StageActions {
  readonly scheduler: ActionScheduler;
  /** The one controller outside the page. None is connected until the person asks for it. */
  readonly link: ControllerLink;
  /** Takes the sound of the line under way, from the page; a controller streams its own. Null while she is muted. */
  speech: StreamedSpeech | null = null;
  private speaker: Speaker | null = null;
  private readonly life = new AbortController();
  private held: readonly Claim[] = [];
  private last = performance.now();
  private owed = 0;
  private frame = 0;
  private stepping = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly stage: EmbodimentStage, private readonly page: ActionPage) {
    this.scheduler = new ActionScheduler(new StageBody(stage, page, () => page.sound ?? this.speech));
    this.link = new ControllerLink(this.scheduler, {
      addresses: page.addresses ?? [], onResult: page.onResult, speech: () => (page.sound ? streamed(page.sound) : this.speech), touches: () => (this.resting || !stage.abilities ? null : stage.touches),
    });
    document.addEventListener('visibilitychange', () => {
      this.run();
      // At once: the next look at the clock may be far away in a hidden page, and sound would go on until then.
      this.scheduler.suspend(this.resting);
      if (!this.stepping) this.step();
    }, { signal: this.life.signal });
    this.run();
  }

  connect(tell: (result: ActionResult) => void): ActionSession { return this.scheduler.connect(tell); }

  /**
   * The person poses her or changes the room, until this is called with false. What needs her body ends, what she holds goes
   * back to where it stood or settles below her hand, and a controller outside the page is told that she is busy.
   */
  edit(on: boolean): void {
    this.scheduler.edit(on);
    if (on) for (const hand of SIDES) this.stage.objects?.drop(hand);
  }

  /** Lets her be heard. Call it while the person presses something, or the browser refuses and this rejects. */
  async unmute(): Promise<void> {
    if (this.speaker) return;
    const speaker = await openSpeaker();
    // Pressed twice, or too late.
    if (this.speaker || this.life.signal.aborted) { speaker.close(); return; }
    this.speaker = speaker;
    this.speech = new StreamedSpeech(speaker);
    this.stage.setSpeech(this.speech.loudness);
  }

  /** A line that is being spoken fails. Captions go on. */
  mute(): void {
    if (!this.speaker) return;
    this.speech!.stop();
    this.speaker.close();
    this.stage.setSpeech(null);
    this.speaker = this.speech = null;
  }

  /** Ends everything. Callers still hear how. */
  dispose(): void {
    if (this.life.signal.aborted) return;
    this.life.abort();
    this.rest();
    this.link.disconnect();
    this.scheduler.stop();
    this.mute();
    // Inside a step that one delivers the rest when it is done.
    if (!this.stepping) this.step();
  }

  /** She takes no steps, so nothing she is asked for could come to an end. */
  private get resting(): boolean { return document.hidden || (this.stage.abilities?.paused ?? false); }

  private rest(): void {
    cancelAnimationFrame(this.frame);
    clearInterval(this.timer);
  }

  private run(): void {
    this.rest();
    if (document.hidden) { this.timer = setInterval(() => { this.advance(); }, HIDDEN_MS); return; }
    const tick = (): void => {
      this.frame = requestAnimationFrame(tick);
      this.advance();
    };
    this.frame = requestAnimationFrame(tick);
  }

  private advance(): void {
    const now = performance.now();
    this.owed = Math.min(LONGEST_PAUSE, this.owed + now - this.last);
    this.last = now;
    // A listener may dispose of this in the middle.
    for (; this.owed >= STEP_MS && !this.life.signal.aborted; this.owed -= STEP_MS) this.step();
  }

  private step(): void {
    const held = this.stage.held.filter(({ owner }) => owner === PERSON).flatMap(({ effector }) => HELD[effector]);
    const [taken, left] = [held.filter(claim => !this.held.includes(claim)), this.held.filter(claim => !held.includes(claim))];
    this.held = held;
    if (taken.length > 0) this.scheduler.grab(taken);
    if (left.length > 0) this.scheduler.letGo(left);
    this.scheduler.suspend(this.resting);
    this.stepping = true;
    this.scheduler.step();
    this.stepping = false;
    if (this.life.signal.aborted) this.scheduler.step();
    this.link.tend();
    this.page.step?.();
  }
}
