/**
 * What the experimental `ultra` quality adds to the stage. Every part can be left out by itself, to
 * compare pictures and to see what each one costs. Loads no three.js.
 */
export interface HifiFeatures {
  /** Cloth and soft tissue are simulated instead of following their bones. */
  readonly physics: boolean;
  /** Shadows are sharp where they touch and soften with distance. */
  readonly softShadows: boolean;
  /** Creases and contacts take away the light that comes from everywhere. */
  readonly occlusion: boolean;
  /** Light wanders through skin, hair and thin cloth. */
  readonly scattering: boolean;
  /** The room itself lights her and is mirrored in her eyes. */
  readonly roomLight: boolean;
}

const ALL: HifiFeatures = { physics: true, softShadows: true, occlusion: true, scattering: true, roomLight: true };

/** Null for every other quality: then nothing of this is loaded, compiled or drawn. */
export function hifiFeatures(quality: string | undefined, chosen: Partial<HifiFeatures> = {}): HifiFeatures | null {
  return quality === 'ultra' ? { ...ALL, ...chosen } : null;
}
