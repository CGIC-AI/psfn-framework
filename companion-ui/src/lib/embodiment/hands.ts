import type { TurnState } from './director.js';
import { approach, smoothstep } from './ease.js';

export const SIDES = ['left', 'right'] as const;
export type Side = typeof SIDES[number];

/** Degrees a finger bends further than the motion has it, and how far it goes away from its neighbours. */
export interface FingerPose { curl: number; spread: number }
/** `lift` is how far a finger that lies on something rises from it, in degrees. */
interface LivingFinger extends FingerPose { lift: number }

/** Thumb, index, middle, ring and little finger. */
const COUNT = 5;
const THUMB = 0;

type Kind = 'ripple' | 'squeeze' | 'stretch' | 'rub' | 'tap';

interface Fidget {
  readonly kind: Kind;
  readonly strength: number;
  /** The finger that begins or that taps, and which way a ripple runs. */
  readonly finger: number;
  readonly way: 1 | -1;
  time: number;
}

/** How long each of them takes, in seconds. */
const LASTS: Readonly<Record<Kind, number>> = { ripple: 1.15, squeeze: 1.9, stretch: 2, rub: 1.9, tap: 0.95 };

/** Seconds until a hand settles anew, and until it does something small. */
const HABITS: Readonly<Record<TurnState, { readonly settle: readonly [number, number]; readonly fidget: readonly [number, number] }>> = {
  idle: { settle: [2, 5.5], fidget: [3.5, 10] },
  listening: { settle: [3, 7], fidget: [5, 13] },
  thinking: { settle: [2, 5], fidget: [2.5, 7] },
  talking: { settle: [1, 3], fidget: [3, 8] },
};
/** How far a hand closes around one that holds it. */
const CLASP = 24;

/** Up, a moment there, and down again. */
const swell = (time: number, rise: number, hold: number, fall: number): number =>
  time < rise ? smoothstep(time / rise) : 1 - smoothstep((time - rise - hold) / fall);

class RestingHand {
  readonly fingers: readonly LivingFinger[] = Array.from({ length: COUNT }, () => ({ curl: 0, spread: 0, lift: 0 }));
  /** Degrees the wrist bends down and turns. */
  readonly wrist = { bend: 0, turn: 0 };
  held = false;
  /** Fingers that lie on something: on a thigh, or on the other hand. */
  resting: readonly boolean[] = [];
  private time: number;
  private settle = 0;
  private wait: number;
  private fidget: Fidget | null = null;
  private clasp = 0;
  private wristGoal = { bend: 0, turn: 0 };
  /** Where each finger rests, where it will rest, and the seconds until it follows its neighbour there. */
  private readonly rests = Array.from({ length: COUNT }, () => ({ curl: 0, spread: 0, goalCurl: 0, goalSpread: 0, delay: 0 }));

  constructor(private readonly random: () => number) {
    // Two hands never begin at the same place.
    this.time = this.between(0, 60);
    this.wait = this.between(1, 5);
  }

  advance(dt: number, state: TurnState, haste: number): void {
    const { settle, fidget } = HABITS[state];
    this.time += dt * haste;
    this.settle -= dt * haste;
    if (this.settle <= 0) { this.settle = this.between(...settle); this.relax(); }
    this.wait -= dt * haste ** 2;
    if (this.wait <= 0 && !this.fidget) { this.wait = this.between(...fidget); this.begin(); }
    if (this.fidget && (this.fidget.time += dt) >= LASTS[this.fidget.kind]) this.fidget = null;
    this.clasp = approach(this.clasp, this.held ? 1 : 0, dt, 0.25);

    this.wrist.bend = approach(this.wrist.bend, this.wristGoal.bend, dt, 0.7);
    this.wrist.turn = approach(this.wrist.turn, this.wristGoal.turn, dt, 0.7);
    this.rests.forEach((rest, at) => {
      rest.delay -= dt;
      if (rest.delay <= 0) {
        rest.curl = approach(rest.curl, rest.goalCurl, dt, 0.32);
        rest.spread = approach(rest.spread, rest.goalSpread, dt, 0.4);
      }
      // Never quite still, and each finger a little after its neighbour.
      const drift = 2.4 * Math.sin(this.time * 0.85 - at * 0.6) + 1.3 * Math.sin(this.time * 1.9 + at * 1.7);
      const { curl, spread } = this.fidgeting(at);
      const free = 1 - this.clasp;
      const finger = this.fingers[at]!;
      // What lies on something cannot bend into it. It rises instead, and comes down again: that is how fingers tap.
      const lies = curl > 0 && (this.resting[at] ?? false);
      finger.lift = approach(finger.lift, lies ? curl * free : 0, dt, 0.03);
      finger.curl = (rest.curl + drift + (lies ? 0 : curl)) * free + CLASP * this.clasp;
      finger.spread = (rest.spread + spread) * free;
    });
  }

  /** Another way to hold the hand without thinking about it. */
  private relax(): void {
    const whole = this.between(-6, 15);
    const fan = this.between(-1.5, 3.5);
    const spread = this.between(-1.5, 3);
    const fromLittle = this.random() < 0.65;
    this.wristGoal = { bend: this.between(-3, 4), turn: this.between(-3, 3) };
    this.rests.forEach((rest, at) => {
      rest.goalCurl = at === THUMB ? this.between(-7, 12) : whole + fan * (at - 2) + this.between(-5, 5);
      rest.goalSpread = spread;
      rest.delay = (fromLittle ? COUNT - 1 - at : at) * 0.075;
    });
  }

  private begin(): void {
    const idea = this.random();
    const kind = idea < 0.32 ? 'ripple' : idea < 0.52 ? 'squeeze' : idea < 0.66 ? 'stretch' : idea < 0.84 ? 'rub' : 'tap';
    this.fidget = {
      kind, time: 0, strength: this.between(0.7, 1.1), finger: this.random() < 0.7 ? 1 : 3, way: this.random() < 0.7 ? -1 : 1,
    };
  }

  private fidgeting(at: number): FingerPose {
    if (!this.fidget) return { curl: 0, spread: 0 };
    const { kind, time, strength, finger, way } = this.fidget;
    const only = (curl: number, spread = 0): FingerPose => ({ curl: curl * strength, spread: spread * strength });
    switch (kind) {
      case 'ripple': {
        if (at === THUMB) return only(0);
        const turn = way === 1 ? at - 1 : COUNT - 1 - at;
        return only(25 * swell(Math.max(0, time - turn * 0.13), 0.2, 0.04, 0.42));
      }
      case 'squeeze':
        return only((at === THUMB ? 9 : 15) * swell(Math.max(0, time - (COUNT - 1 - at) * 0.05), 0.5, 0.25, 0.8), -1.5 * swell(time, 0.5, 0.25, 0.8));
      case 'stretch': {
        const open = swell(time, 0.5, 0.4, 0.95);
        return only((at === THUMB ? -7 : -11) * open, 6 * open);
      }
      case 'rub': {
        // The thumb goes to and fro along a finger that comes to meet it.
        const near = swell(time, 0.35, 0.95, 0.55);
        if (at === THUMB) return only(near * (9 + 7 * Math.sin(time * 9)));
        return only(at < 3 ? 12 * near : 4 * near);
      }
      case 'tap':
        return only(at !== finger ? 0 : 17 * (swell(time, 0.12, 0, 0.2) + (time > 0.4 ? swell(time - 0.4, 0.12, 0, 0.3) : 0)));
    }
  }

  private between(low: number, high: number): number { return low + (high - low) * this.random(); }
}

/** What her hands do while nobody thinks of them. The motions open and close all fingers as one; here each has a life of its own. */
export class Hands {
  private readonly hands: Readonly<Record<Side, RestingHand>>;

  constructor(random: () => number = Math.random) { this.hands = { left: new RestingHand(random), right: new RestingHand(random) }; }

  /** The hand that somebody holds closes around theirs. */
  hold(side: Side | null): void { for (const one of SIDES) this.hands[one].held = one === side; }

  /** Tells a hand which of its fingers lie on something. */
  rest(side: Side, fingers: readonly boolean[]): void { this.hands[side].resting = fingers; }

  /** `haste` is how much faster than at rest her feelings make her. */
  advance(dt: number, state: TurnState, haste: number): void { for (const side of SIDES) this.hands[side].advance(dt, state, haste); }

  pose(side: Side): Pick<RestingHand, 'fingers' | 'wrist'> { return this.hands[side]; }
}
