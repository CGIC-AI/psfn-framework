import { COMPANION_SCREEN_SHOTS, type CompanionScreenShot } from '../../../../src/shared/contracts/companion-screen.js';

/** Where the camera stands for each shot. Pure arithmetic: metres in, metres out. */

/** How much of her is in the picture: down to the shoulders, the chest, the hips, the knees or the feet. */
export type StageShot = CompanionScreenShot;
export const STAGE_SHOTS = COMPANION_SCREEN_SHOTS;

/** The standing figure: where it stands, heights above the origin, and half its width at the shoulders. */
export interface Figure {
  readonly x: number;
  readonly z: number;
  readonly floor: number;
  readonly knees: number;
  readonly hips: number;
  readonly shoulders: number;
  readonly eyes: number;
  /** Top of everything, ears and hair included. */
  readonly crown: number;
  readonly halfWidth: number;
}

/** Share of the canvas height that the page covers with its own controls. */
export interface StageInsets {
  readonly top: number;
  readonly bottom: number;
}

interface Frame {
  readonly distance: number;
  /** Height the camera looks at. */
  readonly target: number;
  /** The lowest part of her that belongs into this picture. */
  readonly low: number;
}

/** A long lens keeps a face looking like itself. */
export const FIELD_OF_VIEW = 26;
/** Height of the picture for every metre of distance. */
export const PICTURE_SLOPE = Math.tan(FIELD_OF_VIEW * Math.PI / 360) * 2;

/** The widths are shares of her shoulders. A face may cut them off, a whole figure leaves room for hands and tail. */
const WIDTHS: Readonly<Record<StageShot, number>> = { face: 0.76, bust: 0.94, half: 1.08, knees: 1.24, full: 1.35 };

/** All shots of one figure in one picture, and the way of the camera from the closest to the widest. */
export class Framing {
  readonly nearest: number;
  readonly farthest: number;
  private readonly frames: Readonly<Record<StageShot, Frame>>;

  constructor(private readonly figure: Figure, aspect: number, private readonly insets: StageInsets) {
    const { floor, knees, hips, shoulders, eyes, crown, halfWidth } = figure;
    const height = crown - floor;
    const open = Math.max(0.3, 1 - insets.top - insets.bottom);
    let closer = 0;
    const frame = (shot: StageShot, low: number): Frame => {
      const whole = shot === 'full';
      const high = crown + height * (whole ? 0.05 : 0.035);
      const visible = Math.max((high - low) / open, halfWidth * 2 * WIDTHS[shot] / Math.max(aspect, 0.2), closer * 1.02);
      closer = visible;
      // Spare height goes below what a close shot shows and is shared around a whole figure; never above the head.
      const spare = visible * open - (high - low);
      return { distance: visible / PICTURE_SLOPE, target: high + (whole ? spare / 2 : 0) + visible * (insets.top - 0.5), low };
    };
    this.frames = {
      face: frame('face', shoulders - height * 0.05),
      bust: frame('bust', (shoulders + hips) / 2),
      // Hands that hang at her sides belong to it.
      half: frame('half', hips - height * 0.06),
      knees: frame('knees', knees - height * 0.03),
      // Some floor under the feet.
      full: frame('full', floor - height * 0.05),
    };
    this.nearest = Math.min((crown - eyes) * 2.6 / PICTURE_SLOPE, this.frames.face.distance * 0.9);
    this.farthest = Math.max(this.frames.full.distance, height * 1.5 / PICTURE_SLOPE / Math.min(1, aspect * 1.6));
  }

  distance(shot: StageShot): number { return this.frames[shot].distance; }

  /** Angle from straight above, in radians, that puts the camera level with her eyes. */
  polar(shot: StageShot): number {
    const { target, distance } = this.frames[shot];
    const { eyes, crown, floor } = this.figure;
    return Math.acos((eyes - target) / Math.max(distance, crown - floor));
  }

  /** Where the camera looks from this far away: coming closer leads to her eyes, going back past every shot. */
  targetAt(distance: number): number {
    const way = [{ distance: this.nearest, target: this.figure.eyes }, ...STAGE_SHOTS.map(shot => this.frames[shot])];
    const next = way.findIndex(place => place.distance > distance);
    if (next === 0) return way[0]!.target;
    if (next < 0) return way.at(-1)!.target;
    const [near, far] = [way[next - 1]!, way[next]!];
    return near.target + (far.target - near.target) * (distance - near.distance) / (far.distance - near.distance);
  }

  /** What a picture shows of her that is taken from this far away, looking at this height. */
  shotAt(distance: number, target: number): StageShot {
    const bottom = target + distance * PICTURE_SLOPE * (this.insets.bottom - 0.5);
    // A shot counts from halfway between its lower edge and the one before.
    return [...STAGE_SHOTS].reverse().find((shot, index, shots) => {
      const before = shots[index + 1];
      return before === undefined || bottom < (this.frames[shot].low + this.frames[before].low) / 2;
    })!;
  }
}
