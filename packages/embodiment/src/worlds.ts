/** Avatar packages, rooms and everything that is saved of them, on this device or as an archive. Loads no three.js. */
export * from '../../../companion-ui/src/lib/embodiment/documents/index.js';
export { missingIn, motionsOf, openAvatar } from '../../../companion-ui/src/lib/embodiment/sidecars/index.js';
export type { AvatarPackage, AvatarPackageManifest, SavedLook } from '../../../companion-ui/src/lib/embodiment/sidecars/index.js';
export * from '../../../companion-ui/src/lib/embodiment/storage/index.js';
/** An avatar package may come as one archive too. */
export { ZipReader } from '../../../companion-ui/src/lib/embodiment/storage/zip.js';
export { inverse, within } from '../../../companion-ui/src/lib/embodiment/world/place.js';
export { parseScene, SCENE_SCHEMA } from '../../../companion-ui/src/lib/embodiment/world/scene.js';
export type { AnchorKind, Scene, SceneAnchor, SceneObject, Transform } from '../../../companion-ui/src/lib/embodiment/world/scene.js';
export { STUDIO } from '../../../companion-ui/src/lib/embodiment/world/studio.js';
