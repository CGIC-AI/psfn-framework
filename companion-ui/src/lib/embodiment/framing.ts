/** Where the camera stands for each view. Pure arithmetic: metres in, metres out. */

/** `portrait` is head to chest or waist, `full` is head to feet. */
export type StageView = 'portrait' | 'full';

/** The standing figure: where it stands, heights above the origin, and half its width at the shoulders. */
export interface Figure {
  readonly x: number;
  readonly z: number;
  readonly floor: number;
  readonly hips: number;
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

export interface Shot {
  /** Height the camera looks at. */
  readonly target: number;
  readonly distance: number;
  /** Angle from straight above, in radians, that puts the camera level with her eyes. */
  readonly polar: number;
  readonly nearest: number;
  readonly farthest: number;
}

/** A long lens keeps a face looking like itself. */
export const FIELD_OF_VIEW = 26;
/** Height of the picture for every metre of distance. */
export const PICTURE_SLOPE = Math.tan(FIELD_OF_VIEW * Math.PI / 360) * 2;

export function frameFigure(view: StageView, figure: Figure, aspect: number, insets: StageInsets): Shot {
  const height = figure.crown - figure.floor;
  const open = Math.max(0.3, 1 - insets.top - insets.bottom);
  const across = figure.halfWidth * 2 * (view === 'full' ? 1.35 : 1) / Math.max(aspect, 0.2);
  // The full figure keeps some floor under the feet.
  const low = view === 'full' ? figure.floor - height * 0.05 : figure.hips + (figure.eyes - figure.hips) * 0.25;
  const high = figure.crown + height * (view === 'full' ? 0.05 : 0.035);
  const visible = Math.max((high - low) / open, across);
  // Spare height goes below the chest in a portrait and is shared in a full view; never above the head.
  const spare = visible * open - (high - low);
  const top = high + (view === 'full' ? spare / 2 : 0) + visible * insets.top;
  const distance = visible / PICTURE_SLOPE;
  const target = top - visible / 2;
  return {
    target,
    distance,
    polar: Math.acos((figure.eyes - target) / Math.max(distance, height)),
    nearest: (figure.crown - figure.eyes) * 2.6 / PICTURE_SLOPE,
    farthest: Math.max(distance, height * 1.5 / PICTURE_SLOPE / Math.min(1, aspect * 1.6)),
  };
}
