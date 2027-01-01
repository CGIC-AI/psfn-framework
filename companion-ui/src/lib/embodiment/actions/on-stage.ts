import { EMBODIMENT_EXPRESSIONS, holdFor, type EmbodimentExpression, type EmbodimentGesture } from '../protocol.js';
import type { PERSON as PERSON_ON_STAGE } from '../reach/posing.js';
import type { Effector } from '../reach/solver.js';
import type { EmbodimentStage } from '../stage.js';
import { LIMITS, ticksFor, type Abilities, type ActionResult, type Anchor, type Claim, type Hand, type Point, type Target } from './catalog.js';
import type { CueTrack } from './cues.js';
import type { Performer, SoundState } from './performer.js';
import { ActionScheduler, type ActionSession } from './scheduler.js';

/** An anchor and where it is right now. */
export interface AnchorPlace extends Anchor { readonly at: Point }

/** How the page plays the sound of a line. */
export interface LineSound {
  readonly start: (text: string, cues: CueTrack) => void;
  readonly state: () => SoundState;
  /** Fades out within 15 ms. Called after every line, also after one that was heard to its end. */
  readonly stop: () => void;
}

/** What the page around the stage contributes. */
export interface ActionPage {
  /** Shows a line, or nothing for null. */
  readonly caption: (text: string | null) => void;
  readonly sound?: LineSound;
  /** Places a hand can be sent to by name. Asked anew each time. */
  readonly anchors?: () => readonly AnchorPlace[];
  /** Called once a step, for example to `tend` the bridge of a controller. */
  readonly step?: () => void;
}

const STEP_MS = 1000 / 60;
/** After a longer pause than this every action would be over anyway, in milliseconds. */
const LONGEST_PAUSE = 70_000;
/** How often the clock is looked at while the page is hidden, where a browser draws nothing. */
const HIDDEN_MS = 250;
/** Outlasts every action; the scheduler is what ends it. */
const HOLD_MS = LIMITS.holdMs * 2;
/** How long a feeling or a look takes to go when nobody asks for it any more. */
const LEAVE_MS = 500;
/** A hand that came no nearer, by more than this in metres, for so many steps will not get there. */
const NEARER = 0.001;
const STALLED = ticksFor(500);
/** The hand is there; see `run.ts`. */
const THERE = 0.02;

/** The stage acts out each id once, so no two of these objects may use the same one. */
let asked = 0;

const PERSON: typeof PERSON_ON_STAGE = 'person';
const OWNER = 'action';
const WRIST = { left: 'leftHand', right: 'rightHand' } as const satisfies Record<Hand, Effector>;
/** What the person has in hand when they hold this part. Feet and hips carry everything above them. */
const HELD: Readonly<Record<Effector, readonly Claim[]>> = {
  leftHand: ['leftArm'], rightHand: ['rightArm'], head: ['gaze'], hips: ['base'], leftFoot: ['base'], rightFoot: ['base'],
};

/** How near a hand has come so far, and how many steps the figure had taken then. */
interface Approach { best: number; since: number }

/** The body of the actions, as the stage offers it. */
class StageBody implements Performer {
  readonly posture = 'standing';
  private face: { readonly name: EmbodimentExpression; readonly weight: number } | null = null;
  private looking = false;
  private readonly approaches = new Map<Hand, Approach>();

  constructor(private readonly stage: EmbodimentStage, private readonly page: ActionPage) {}

  get abilities(): Abilities {
    const able = this.stage.abilities;
    const say = this.page.sound ? ['caption', 'sound'] as const : ['caption'] as const;
    if (!able) return { lookAt: [], expressions: [], gestures: [], say, reach: [] };
    return {
      lookAt: ['viewer'],
      expressions: EMBODIMENT_EXPRESSIONS,
      // Her motions move the whole body, so both arms are taken.
      gestures: able.gestures.map(name => ({ name, hands: ['both'] })),
      say,
      reach: able.poses ? ['left', 'right'] : [],
    };
  }

  get anchors(): readonly Anchor[] { return this.page.anchors?.() ?? []; }

  look(target: Target | null): void {
    this.looking = target !== null;
    this.act();
  }

  express(name: string | null, weight: number): void {
    this.face = name === null ? null : { name: name as EmbodimentExpression, weight };
    this.act();
  }

  gesture(name: string): void { this.act(name as EmbodimentGesture); }
  gesturing(): boolean | 'blocked' {
    const { gesture } = this.stage;
    return gesture === 'none' ? 'blocked' : gesture === 'playing';
  }
  dropGesture(): void { this.stage.dropGesture(); }

  reach(hand: Hand, target: Target | null): void {
    this.approaches.delete(hand);
    const at = typeof target === 'string' ? this.page.anchors?.().find(({ id }) => id === target)?.at : target;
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
    return steps - approach.since >= STALLED ? 'unreachable' : missing;
  }

  caption(text: string | null): void { this.page.caption(text); }
  startSound(text: string, cues: CueTrack): void { this.page.sound?.start(text, cues); }
  sound(): SoundState { return this.page.sound?.state() ?? { phase: 'failed', reason: 'audioUnavailable' }; }
  stopSound(): void { this.page.sound?.stop(); }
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

/**
 * Actions for a figure on a stage. Keeps their clock, also while the page is hidden, and takes an arm away from them as
 * soon as the person holds it. While it is in use nobody else should call `act`, `reach` or `setMouth` on that stage.
 */
export class StageActions {
  readonly scheduler: ActionScheduler;
  private readonly life = new AbortController();
  private held: readonly Claim[] = [];
  private last = performance.now();
  private owed = 0;
  private frame = 0;
  private stepping = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly stage: EmbodimentStage, private readonly page: ActionPage) {
    this.scheduler = new ActionScheduler(new StageBody(stage, page));
    document.addEventListener('visibilitychange', () => { this.run(); }, { signal: this.life.signal });
    this.run();
  }

  connect(tell: (result: ActionResult) => void): ActionSession { return this.scheduler.connect(tell); }

  /** Ends everything. Callers still hear how. */
  dispose(): void {
    if (this.life.signal.aborted) return;
    this.life.abort();
    this.rest();
    this.scheduler.stop();
    // Inside a step that one delivers the rest when it is done.
    if (!this.stepping) this.step();
  }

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
    this.stepping = true;
    this.scheduler.step();
    this.stepping = false;
    if (this.life.signal.aborted) this.scheduler.step();
    this.page.step?.();
  }
}
