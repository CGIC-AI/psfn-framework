/**
 * What the package offers. The stage itself lives in `companion-ui`, where the apps of this repository import it
 * by path; the words that a page needs to ask it for something are added here.
 */
export * from '../../../companion-ui/src/lib/embodiment/index.js';
export { STAGE_SHOTS } from '../../../companion-ui/src/lib/embodiment/framing.js';
export { measureStage } from '../../../companion-ui/src/lib/embodiment/measuring.js';
export type { HifiFeatures } from '../../../companion-ui/src/lib/embodiment/hifi.js';
export { EMBODIMENT_EXPRESSIONS, EMBODIMENT_GESTURES } from '../../../companion-ui/src/lib/embodiment/protocol.js';
export type {
  EmbodimentActionPayload, EmbodimentExpression, EmbodimentGesture,
} from '../../../companion-ui/src/lib/embodiment/protocol.js';
export { QUALITY_CHOICES } from '../../../companion-ui/src/lib/embodiment/quality.js';
export { STAGE_BACKDROPS, STAGE_LIGHTS, STAGE_LOOKS } from '../../../companion-ui/src/lib/embodiment/scene.js';
export type { StageBackdrop, StageFraming, StageLight, StageLook } from '../../../companion-ui/src/lib/embodiment/scene.js';
