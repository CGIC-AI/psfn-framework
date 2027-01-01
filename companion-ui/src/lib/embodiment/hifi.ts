import { chooseProfile, isWeak, type DeviceFacts, type QualityChoice } from './quality.js';

/**
 * What the stage can do beyond a lit figure that moves. Every part can be left out by itself, to compare pictures and
 * to see what each one costs. Loads no three.js.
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
  /** Forces may move her arms, so that they give way when they are pushed. Still only where somebody asks for it. */
  readonly yielding: boolean;
}

const NONE: HifiFeatures = { physics: false, softShadows: false, occlusion: false, scattering: false, roomLight: false, yielding: false };
const ALL: HifiFeatures = { physics: true, softShadows: true, occlusion: true, scattering: true, roomLight: true, yielding: true };
/** What a good phone does without getting hot: no second look at the picture, and no wide search in the shadows. */
const POCKET: HifiFeatures = { ...ALL, softShadows: false, occlusion: false };

/**
 * Where each choice and device begins. From there it is measured: `PictureGovernor` trades detail for fluid motion,
 * and the simulation takes larger steps or leaves the cloth to its springs. `small` is a stage in a corner of the page.
 */
export function chooseFeatures(choice: QualityChoice, device: DeviceFacts, small = false, chosen: Partial<HifiFeatures> = {}): HifiFeatures {
  const features = {
    low: NONE,
    // Whoever picks it gets the plain picture. A device that is left the choice also shows light in skin and hair.
    standard: choice === 'auto' ? POCKET : { ...NONE, physics: !isWeak(device), yielding: true },
    high: ALL,
  }[chooseProfile(choice, device, small)];
  return { ...features, ...chosen };
}

/** Whether the picture itself is drawn in another way, which takes its own lights and shaders. */
export const drawsRich = ({ physics: _, yielding: __, ...picture }: HifiFeatures): boolean => Object.values(picture).some(Boolean);
