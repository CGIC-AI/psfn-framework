import type { StageBackdrop, StageLight, StageLook } from './scene.js';

/** The light that falls on her, as plain numbers. Colours are linear, directions lead from her to the lamp. */

export type Rgb = readonly [number, number, number];

interface Lamp {
  readonly from: Rgb;
  readonly color: Rgb;
  readonly intensity: number;
}

export interface LightRig {
  /** The strongest one; it throws the shadow. */
  readonly key: Lamp;
  /** Near the camera, so that a face stays open. */
  readonly fill: Lamp;
  /** Two from behind lift hair and ears off what stands there. */
  readonly rims: readonly [left: Lamp, right: Lamp];
  /** What comes softly from everywhere: from above, and back from the floor. */
  readonly above: Rgb;
  readonly below: Rgb;
}

type Rigs = Readonly<Record<StageLight, LightRig>>;

/**
 * A small photo studio. Most of the light comes from large panels and a pale floor. The levels by day
 * were fitted to reference renders of a physically based studio; the other three are gels and a dimmer.
 */
const STUDIO: Rigs = {
  day: {
    key: { from: [1.5, 2.3, 2.1], color: [1, 0.95, 0.9], intensity: 0.35 },
    fill: { from: [0, 0.6, 3], color: [1, 0.97, 0.95], intensity: 0.9 },
    rims: [
      { from: [-1.5, 2.2, -1.7], color: [0.95, 0.97, 1], intensity: 0.7 },
      { from: [1.9, 1.7, -1.5], color: [1, 0.93, 0.87], intensity: 1.2 },
    ],
    above: [0.45, 0.44, 0.435],
    below: [0.9, 0.873, 0.855],
  },
  sunset: {
    key: { from: [-2.2, 0.8, 1.9], color: [1, 0.72, 0.5], intensity: 0.75 },
    fill: { from: [0, 0.6, 3], color: [1, 0.84, 0.8], intensity: 0.6 },
    rims: [
      { from: [-1.8, 1.2, -1.7], color: [1, 0.62, 0.42], intensity: 1.6 },
      { from: [1.9, 1.7, -1.5], color: [0.86, 0.6, 1], intensity: 1 },
    ],
    above: [0.44, 0.36, 0.42],
    below: [0.8, 0.62, 0.56],
  },
  evening: {
    key: { from: [1.7, 1.5, 2], color: [1, 0.8, 0.58], intensity: 0.7 },
    fill: { from: [0, 0.6, 3], color: [1, 0.88, 0.8], intensity: 0.42 },
    rims: [
      { from: [-1.5, 2, -1.7], color: [0.42, 0.6, 1], intensity: 1.7 },
      { from: [1.9, 1.7, -1.5], color: [1, 0.72, 0.5], intensity: 1.1 },
    ],
    above: [0.27, 0.29, 0.4],
    below: [0.6, 0.5, 0.44],
  },
  night: {
    key: { from: [-1.6, 2.2, 1.8], color: [0.62, 0.75, 1], intensity: 0.5 },
    fill: { from: [0, 0.6, 3], color: [0.8, 0.86, 1], intensity: 0.32 },
    rims: [
      { from: [-1.5, 2.2, -1.7], color: [0.45, 0.62, 1], intensity: 1.9 },
      { from: [1.9, 1.7, -1.5], color: [0.78, 0.58, 1], intensity: 1.5 },
    ],
    above: [0.2, 0.24, 0.38],
    below: [0.34, 0.34, 0.46],
  },
};

/** The apartment: large windows at her right, the lamp at her left. */
const APARTMENT: Rigs = {
  day: {
    key: { from: [-2.2, 1.5, 2.4], color: [1, 0.97, 0.93], intensity: 1.75 },
    fill: { from: [0, 0.6, 3], color: [1, 1, 1], intensity: 0.1 },
    rims: [
      { from: [-1.6, 1.6, -2.4], color: [0.95, 0.98, 1], intensity: 1.35 },
      { from: [1.9, 1.7, -1.5], color: [1, 0.97, 0.94], intensity: 0.65 },
    ],
    above: [0.84, 0.87, 0.96],
    below: [0.76, 0.72, 0.7],
  },
  sunset: {
    key: { from: [-2.6, 0.7, 2.3], color: [1, 0.72, 0.48], intensity: 1.8 },
    fill: { from: [0, 0.6, 3], color: [1, 0.84, 0.86], intensity: 0.15 },
    rims: [
      { from: [-1.6, 1.2, -2.4], color: [1, 0.66, 0.6], intensity: 1.5 },
      { from: [1.9, 1.7, -1.5], color: [0.8, 0.66, 1], intensity: 0.6 },
    ],
    above: [0.62, 0.53, 0.64],
    below: [0.62, 0.46, 0.44],
  },
  evening: {
    key: { from: [2, 1, 1.6], color: [1, 0.77, 0.54], intensity: 1.15 },
    fill: { from: [0, 0.6, 3], color: [1, 0.86, 0.76], intensity: 0.15 },
    rims: [
      { from: [-1.6, 1.4, -2.4], color: [0.45, 0.62, 1], intensity: 1.4 },
      { from: [1.9, 1.2, -1.5], color: [1, 0.72, 0.46], intensity: 0.7 },
    ],
    above: [0.38, 0.36, 0.45],
    below: [0.42, 0.33, 0.3],
  },
  night: {
    key: { from: [2, 1, 1.4], color: [1, 0.74, 0.5], intensity: 0.8 },
    fill: { from: [0, 0.6, 3], color: [0.86, 0.86, 1], intensity: 0.1 },
    rims: [
      { from: [-1.6, 1.4, -2.4], color: [0.42, 0.58, 1], intensity: 0.8 },
      { from: [1.8, 0.9, -2.2], color: [1, 0.7, 0.42], intensity: 1.2 },
    ],
    above: [0.25, 0.25, 0.35],
    below: [0.28, 0.22, 0.21],
  },
};

const mix = (from: number, to: number, share: number): number => from + (to - from) * share;
const mixRgb = (from: Rgb, to: Rgb, share: number): Rgb =>
  [mix(from[0], to[0], share), mix(from[1], to[1], share), mix(from[2], to[2], share)];
const mixLamp = (from: Lamp, to: Lamp, share: number): Lamp =>
  ({ from: mixRgb(from.from, to.from, share), color: mixRgb(from.color, to.color, share), intensity: mix(from.intensity, to.intensity, share) });

export function mixRigs(from: LightRig, to: LightRig, share: number): LightRig {
  return {
    key: mixLamp(from.key, to.key, share),
    fill: mixLamp(from.fill, to.fill, share),
    rims: [mixLamp(from.rims[0], to.rims[0], share), mixLamp(from.rims[1], to.rims[1], share)],
    above: mixRgb(from.above, to.above, share),
    below: mixRgb(from.below, to.below, share),
  };
}

/**
 * Drawn figures want one clear direction: a second light from the front would wash the step between light
 * and shade away again. So the front light gathers in the key, and the shade gets back what the fill gave it.
 */
function forDrawing({ key, fill, rims, above, below }: LightRig): LightRig {
  const front = key.intensity + fill.intensity;
  const brighter = (lamp: Lamp): Lamp => ({ ...lamp, intensity: lamp.intensity * 1.2 });
  return {
    key: { ...key, intensity: front * 1.2 },
    fill: { ...fill, intensity: front * 0.16 },
    rims: [brighter(rims[0]), brighter(rims[1])],
    above: mixRgb(above, below, 0.55),
    below: mixRgb(above, below, 0.8),
  };
}

export function rigFor(look: StageLook, backdrop: StageBackdrop, light: StageLight): LightRig {
  // Whatever picture somebody puts there, it is more likely a room or a place outside than a dark studio.
  const rig = (backdrop === 'studio' ? STUDIO : APARTMENT)[light];
  return look === 'anime' ? forDrawing(rig) : rig;
}
