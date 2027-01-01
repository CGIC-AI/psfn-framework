/**
 * The only door between this folder and PSFN: the words in which she is told what to do, and the form of her files.
 * Whoever wants to use the stage elsewhere replaces this one file. `boundary.test.ts` keeps it that way.
 */
export { avatarFilePath, avatarManifestPath } from '../../../../src/shared/contracts/avatar-manifest.js';
export type { CompanionTouchRegion } from '../../../../src/shared/contracts/companion-relay.js';
export { COMPANION_SCREEN_BACKDROPS, COMPANION_SCREEN_SHOTS, type CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
export {
  EMBODIMENT_BACKDROPS,
  EMBODIMENT_EXPRESSIONS,
  EMBODIMENT_GESTURES,
  EMBODIMENT_HOLD_MS,
  EMBODIMENT_LIGHTS,
  EMBODIMENT_TAILS,
  type EmbodimentActionPayload,
  type EmbodimentBlush,
  type EmbodimentEars,
  type EmbodimentExpression,
  type EmbodimentEyes,
  type EmbodimentGaze,
  type EmbodimentGesture,
  type EmbodimentTail,
} from '../../../../src/shared/contracts/embodiment-action.js';
export { heldFor, holdFor } from '../../../../src/shared/contracts/embodiment-hold.js';
