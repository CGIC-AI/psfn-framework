/** Everything a page needs to put a companion on screen. Loads three.js, so import it lazily. */
export { createEmbodimentStage } from './stage.js';
export type { EmbodimentStage, StageModel, StageOptions } from './stage.js';
export type { StageMotion } from './companion.js';
export type { Reaction, TurnState } from './director.js';
export type { KeepStroke } from './finger.js';
export type { StageInsets, StageShot } from './framing.js';
export { AvatarSource, showAvatar } from './avatar-source.js';
export type { AvatarManifest, OpenAvatarFile } from './avatar-source.js';
export { AvatarModelError } from './model-file.js';
export type { SpeechSource } from './mouth.js';
export type { DeviceClass, QualityChoice } from './quality.js';
export type { BodyRegion } from './touch.js';
