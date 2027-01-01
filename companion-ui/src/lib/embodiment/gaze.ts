import type { EmbodimentGaze } from './protocol.js';
import type { TurnState } from './director.js';
import { approach, clamp } from './ease.js';

/** Degrees. Yaw is positive to her left, pitch is positive downward, as VRM measures a look. */
export interface Look { yaw: number; pitch: number }

/** How far eyes turn before a head has to help, and how much of a look the head takes over anyway. */
const EYE_RANGE = { yaw: 16, pitch: 11 };
const HEAD_RANGE = { yaw: 20, pitch: 12 };
const HEAD_SHARE = 0.4;
/** Past this angle she stops straining after someone behind her shoulder and looks ahead. */
const REACH = { from: 45, to: 75 };

/** Seconds of eye contact and seconds of looking elsewhere, when nobody asked for a direction. */
const HABITS: Readonly<Record<TurnState, { contact: readonly [number, number]; glance: readonly [number, number]; where: readonly Look[] }>> = {
  idle: { contact: [3, 8], glance: [0.8, 2.2], where: [{ yaw: 18, pitch: 3 }, { yaw: -20, pitch: 1 }, { yaw: 9, pitch: 12 }, { yaw: -12, pitch: -6 }] },
  listening: { contact: [6, 13], glance: [0.4, 0.8], where: [{ yaw: 7, pitch: 6 }, { yaw: -7, pitch: 5 }] },
  thinking: { contact: [0.5, 1.2], glance: [1.4, 3], where: [{ yaw: 17, pitch: -12 }, { yaw: -18, pitch: -10 }, { yaw: 13, pitch: 9 }] },
  talking: { contact: [3, 7], glance: [0.5, 1.1], where: [{ yaw: 13, pitch: 5 }, { yaw: -14, pitch: 3 }, { yaw: 9, pitch: -8 }] },
};
/** Seconds of contact for each second of looking elsewhere while nothing happens. */
const USUAL = (3 + 8) / (0.8 + 2.2);
/** Nobody stares, and nobody never looks. */
const MOST_CONTACT = 2;
const ASKED: Readonly<Record<Exclude<EmbodimentGaze, 'partner' | 'wander'>, readonly Look[]>> = {
  away: [{ yaw: 30, pitch: 5 }, { yaw: -30, pitch: 4 }],
  down: [{ yaw: 4, pitch: 26 }, { yaw: -4, pitch: 26 }],
  up: [{ yaw: 6, pitch: -20 }, { yaw: -6, pitch: -20 }],
};

/** Decides where the eyes rest from moment to moment and how the head follows them. */
export class Gaze {
  /** How many times longer she keeps eye contact, and how many times shorter she looks elsewhere. */
  private readonly contact: number;
  /** Turn of the eyes in their sockets. */
  readonly eyes: Look = { yaw: 0, pitch: 0 };
  /** Turn added to the head on top of its motion. */
  readonly head: Look = { yaw: 0, pitch: 0 };
  private offset: Look = { yaw: 0, pitch: 0 };
  private flicker: Look = { yaw: 0, pitch: 0 };
  private elsewhere = false;
  private left = 0;
  private flickerLeft = 0;
  private asked: string = '';

  /** `share` of the time that her eyes rest on the person while nothing happens. Without it she has the habit of everybody. */
  constructor(private readonly random: () => number = Math.random, share?: number) {
    this.contact = share === undefined ? 1 : clamp(Math.sqrt(share / (1 - share) / USUAL), 1 / MOST_CONTACT, MOST_CONTACT);
  }

  /**
   * `partner` is the direction from her head, as her motion holds it, to the person watching.
   * Returns true when the eyes leap far enough that people blink while it happens.
   */
  advance(dt: number, asked: EmbodimentGaze | null, state: TurnState, partner: Look): boolean {
    const key = asked ?? state;
    this.left -= dt;
    if (key !== this.asked) { this.asked = key; this.elsewhere = false; this.left = 0; this.settle(asked, state, true); }
    else if (this.left <= 0) this.settle(asked, state, false);
    this.flickerLeft -= dt;
    if (this.flickerLeft <= 0) {
      this.flickerLeft = this.between(0.25, 1.5);
      this.flicker = { yaw: (this.random() - 0.5) * 2.6, pitch: (this.random() - 0.5) * 1.8 };
    }

    const angle = Math.hypot(partner.yaw, partner.pitch);
    const near = 1 - clamp((angle - REACH.from) / (REACH.to - REACH.from), 0, 1);
    const goal = { yaw: partner.yaw * near + this.offset.yaw, pitch: partner.pitch * near + this.offset.pitch };
    this.head.yaw = approach(this.head.yaw, clamp(goal.yaw * HEAD_SHARE, -HEAD_RANGE.yaw, HEAD_RANGE.yaw), dt, 0.3);
    this.head.pitch = approach(this.head.pitch, clamp(goal.pitch * HEAD_SHARE, -HEAD_RANGE.pitch, HEAD_RANGE.pitch), dt, 0.3);
    const yaw = clamp(goal.yaw - this.head.yaw + this.flicker.yaw, -EYE_RANGE.yaw, EYE_RANGE.yaw);
    const pitch = clamp(goal.pitch - this.head.pitch + this.flicker.pitch, -EYE_RANGE.pitch, EYE_RANGE.pitch);
    const leap = Math.hypot(yaw - this.eyes.yaw, pitch - this.eyes.pitch) > 14;
    // Eyes jump; they do not glide.
    this.eyes.yaw = approach(this.eyes.yaw, yaw, dt, 0.026);
    this.eyes.pitch = approach(this.eyes.pitch, pitch, dt, 0.026);
    return leap;
  }

  /** Reduced motion: eyes straight at the partner, no life of their own. */
  rest(partner: Look): void {
    this.head.yaw = this.head.pitch = 0;
    this.eyes.yaw = clamp(partner.yaw, -EYE_RANGE.yaw, EYE_RANGE.yaw);
    this.eyes.pitch = clamp(partner.pitch, -EYE_RANGE.pitch, EYE_RANGE.pitch);
  }

  private settle(asked: EmbodimentGaze | null, state: TurnState, fresh: boolean): void {
    if (asked === 'partner') { this.offset = { yaw: 0, pitch: 0 }; this.left = Infinity; return; }
    if (asked === 'wander') {
      this.offset = { yaw: (this.random() - 0.5) * 44, pitch: (this.random() - 0.45) * 20 };
      this.left = this.between(0.9, 3);
      return;
    }
    if (asked !== null) {
      this.offset = this.pick(ASKED[asked]);
      this.left = Infinity;
      return;
    }
    const habit = HABITS[state];
    // A thinker looks away first; everyone else starts with their eyes on the partner.
    this.elsewhere = fresh ? state === 'thinking' : !this.elsewhere;
    this.offset = this.elsewhere ? this.pick(habit.where) : { yaw: 0, pitch: 0 };
    this.left = this.elsewhere ? this.between(...habit.glance) / this.contact : this.between(...habit.contact) * this.contact;
  }

  private pick(looks: readonly Look[]): Look {
    return looks[Math.min(looks.length - 1, Math.floor(this.random() * looks.length))]!;
  }

  private between(low: number, high: number): number { return low + (high - low) * this.random(); }
}
