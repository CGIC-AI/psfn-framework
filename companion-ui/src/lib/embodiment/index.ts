/** Everything a page needs to put a companion on screen. Loads three.js, so import it lazily. */
export { createEmbodimentStage } from './stage.js';
export type { EmbodimentStage, SceneOptions, StageAbilities, StageModel, StageObjects, StageOptions } from './stage.js';
export type { StageState } from './state.js';
export type { StageMotion } from './companion.js';
export type { GestureState, Reaction, TurnState } from './director.js';
export type { KeepStroke } from './finger.js';
export type { StageInsets, StageShot } from './framing.js';
export { AvatarSource, showAvatar } from './avatar-source.js';
export type { AvatarManifest, OpenAvatarFile } from './avatar-source.js';
export { AvatarModelError } from './model-file.js';
export type {
  LevelChange, MeasureOptions, PartOwner, PictureMeasure, StageInsides, StageMeasures, StageMeasuring, StageStats, StageWatcher,
} from './measures.js';
export type { MouthShape, SpeechSource } from './mouth.js';
export type { DeviceClass, Profile, QualityChoice } from './quality.js';
export type { Held, PinFrame, PinOptions, PoseFit, ReachOptions } from './reach/posing.js';
export type {
  ClipPlayer, Editing, Immersive, PartState, PoseEditing, RoomEditing, SpatialControl, SpatialRail, Tool, Unsubscribe,
} from './editing/types.js';
export type { RoomReport } from './editing/room.js';
export type { OneArmGestures } from './one-arm.js';
export { parsePose, POSE_SCHEMA } from './reach/saved-pose.js';
export type { SavedPin, SavedPose } from './reach/saved-pose.js';
export { EFFECTORS } from './reach/effectors.js';
export type { Effector } from './reach/effectors.js';
export type { BodyRegion } from './touch.js';
export type { AvatarPackage, GarmentEntry, MaterialRole, Outfit, SavedLook, ShapeRange, SpringTuning } from './sidecars/index.js';
export type { Wardrobe } from './wardrobe/index.js';
export type { AnchorKind, Scene, SceneAnchor, SceneObject, Transform } from './world/scene.js';
export type { Standing } from './world/place.js';
export type { Room, RoomAnchor } from './world/room.js';
export type { Going, Order, Posture } from './world/travel.js';
